param([switch]$VerifyOnly)
# Reads GR, AU production finish and PGI per chassis from SAP HANA (read-only) and posts them to the
# website (/api/sap-grgi). PGI uses the same SQL as the Planning Schedule workbook's Power Query "PGI".
#   GR : goods receipt 101 at plant 3111 by the chassis serial number (SER03/OBJK), with a PO
#   FG : the same without a PO = AU production finished
#   PGI: NSDM_V_MSEG plant 3111, movement 601, sales order item 10, not reversed -> posting date + document
#   Plan / Production order (PLAF / AFPO+AFKO+AUFK at plant 3111): order number, BOM material, MRP start / finish, delivery date
# Read-only in SAP. -VerifyOnly runs the queries and shows counts without sending anything.
$ErrorActionPreference='Stop'
$mutex=New-Object Threading.Mutex($false,'Local\OrderDeskSapGrGi')
if(-not $mutex.WaitOne(0)){$mutex.Dispose();exit 0}
$resultPath=Join-Path $PSScriptRoot 'sap-last-run.json'
function Unprotect-Value([string]$value){
  if(-not $value){return ''}
  $secure=ConvertTo-SecureString $value
  $pointer=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try{return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)}finally{[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)}
}
function Odbc-Value([string]$v){ if($v -match '[;{}=]'){return '{'+$v.Replace('}','}}')+'}'} ; return $v }
function Sap-Date($v){
  if($v -is [DBNull] -or $null -eq $v){return ''}
  if($v -is [datetime]){return $v.ToString('yyyy-MM-dd')}
  $s=[string]$v; if($s -match '^(\d{4})-?(\d{2})-?(\d{2})'){ if($matches[1] -lt '1971'){return ''}; return "$($matches[1])-$($matches[2])-$($matches[3])" }
  return ''
}
function Json-Text([string]$s){ return '"'+($s -replace '\\','\\' -replace '"','\"')+'"' }
function Read-Rows($connection,[string]$sql,[int[]]$dateColumns){
  # Returns JSON arrays (as text) of every column; date columns become yyyy-MM-dd, rows without a chassis are skipped.
  $command=$connection.CreateCommand(); $command.CommandText=$sql; $command.CommandTimeout=900
  $reader=$command.ExecuteReader(); $rows=New-Object 'System.Collections.Generic.List[string]'
  try{
    while($reader.Read()){
      $cells=New-Object 'System.Collections.Generic.List[string]'
      for($i=0;$i -lt $reader.FieldCount;$i++){
        $v=$reader.GetValue($i)
        if($dateColumns -contains $i){$text=Sap-Date $v}elseif($v -is [DBNull]){$text=''}else{$text=([string]$v).Trim()}
        $cells.Add((Json-Text $text))
      }
      if($cells[0] -ne '""'){$rows.Add('['+($cells -join ',')+']')}
    }
  }finally{$reader.Close()}
  return ,$rows
}
# Goods receipts 101 at plant 3111 found by the chassis serial number on the material document (SER03 + OBJK),
# not through the sales order (new POs are not account-assigned to the sales order). Reversed lines (102) excluded.
# With a PO = received from Longtree (GR); without a PO = AU production finished.
$receiptSql=@'
SELECT DISTINCT o.SERNR AS CHASSIS, m.BUDAT_MKPF AS POSTING_DATE, COALESCE(m.EBELN, '') AS PO, m.MBLNR AS DOC
FROM "SAPHANADB"."OBJK" AS o
JOIN "SAPHANADB"."SER03" AS s ON s.OBKNR = o.OBKNR AND s.BWART = '101'
JOIN "SAPHANADB"."NSDM_V_MSEG" AS m ON m.MBLNR = s.MBLNR AND m.MJAHR = s.MJAHR AND m.ZEILE = s.ZEILE
WHERE m.BWART = '101' AND m.WERKS = '3111' AND o.SERNR IS NOT NULL
  AND CONCAT(m.MBLNR, m.ZEILE) NOT IN (SELECT DISTINCT CONCAT(SMBLN, SMBLP) FROM "SAPHANADB"."NSDM_V_MSEG" WHERE BWART = '102')
'@
$giSql=@'
SELECT DISTINCT obj.SERNR AS CHASSIS, mseg.BUDAT_MKPF AS GI_DATE, mseg.MBLNR AS GI_DOC
FROM (
  SELECT DISTINCT KDAUF, MBLNR, BUDAT_MKPF FROM "SAPHANADB"."NSDM_V_MSEG"
  WHERE KDPOS = 10 AND WERKS = 3111 AND BWART = '601'
    AND CONCAT(MBLNR, ZEILE) NOT IN (SELECT DISTINCT CONCAT(SMBLN, SMBLP) FROM "SAPHANADB"."NSDM_V_MSEG")
) AS mseg
INNER JOIN (
  SELECT DISTINCT VBAK.VBELN, OBJK.SERNR FROM "SAPHANADB"."VBAK"
  LEFT JOIN "SAPHANADB"."SER02" ON VBAK.VBELN = SER02.SDAUFNR AND SER02.POSNR = 10
  LEFT JOIN "SAPHANADB"."OBJK" ON SER02.OBKNR = OBJK.OBKNR
  WHERE SER02.POSNR = 10
) AS obj ON mseg.KDAUF = obj.VBELN
'@
# Planning, 2026-12-08: Plan order or Production order per chassis, its MRP dates (SAP MRP plans them backwards from the
# sales order delivery date) and its BOM material. Plant 3111; linked to the chassis through the sales order serial number
# (SER02 item 10 + OBJK, as the PGI query) and, for production orders, also the order's own serial numbers (SER05).
# Sent to /api/sap-orders after GR / GI; a failure here never stops the GR / GI upload.
$plannedSql=@'
SELECT DISTINCT o.SERNR AS CHASSIS, p.PLNUM AS ORDER_NO, p.MATNR AS MATERIAL, p.PSTTR AS START_DATE, p.PEDTR AS FINISH_DATE, v.VDATU AS DELIVERY_DATE, p.KDAUF AS SALES_ORDER
FROM "SAPHANADB"."PLAF" AS p
JOIN "SAPHANADB"."SER02" AS s ON s.SDAUFNR = p.KDAUF AND s.POSNR = 10
JOIN "SAPHANADB"."OBJK" AS o ON o.OBKNR = s.OBKNR
LEFT JOIN "SAPHANADB"."VBAK" AS v ON v.VBELN = p.KDAUF
WHERE p.PLWRK = '3111' AND o.SERNR IS NOT NULL AND p.KDAUF <> ''
'@
$productionSql=@'
SELECT DISTINCT o.SERNR AS CHASSIS, a.AUFNR AS ORDER_NO, a.MATNR AS MATERIAL, k.GSTRP AS START_DATE, k.GLTRP AS FINISH_DATE, v.VDATU AS DELIVERY_DATE, a.KDAUF AS SALES_ORDER, u.AUART AS ORDER_TYPE
FROM "SAPHANADB"."AFPO" AS a
JOIN "SAPHANADB"."AFKO" AS k ON k.AUFNR = a.AUFNR
JOIN "SAPHANADB"."AUFK" AS u ON u.AUFNR = a.AUFNR
JOIN "SAPHANADB"."SER02" AS s ON s.SDAUFNR = a.KDAUF AND s.POSNR = 10
JOIN "SAPHANADB"."OBJK" AS o ON o.OBKNR = s.OBKNR
LEFT JOIN "SAPHANADB"."VBAK" AS v ON v.VBELN = a.KDAUF
WHERE a.PWERK = '3111' AND o.SERNR IS NOT NULL AND a.KDAUF <> '' AND COALESCE(u.LOEKZ, '') <> 'X'
UNION
SELECT DISTINCT o.SERNR AS CHASSIS, a.AUFNR AS ORDER_NO, a.MATNR AS MATERIAL, k.GSTRP AS START_DATE, k.GLTRP AS FINISH_DATE, v.VDATU AS DELIVERY_DATE, a.KDAUF AS SALES_ORDER, u.AUART AS ORDER_TYPE
FROM "SAPHANADB"."AFPO" AS a
JOIN "SAPHANADB"."AFKO" AS k ON k.AUFNR = a.AUFNR
JOIN "SAPHANADB"."AUFK" AS u ON u.AUFNR = a.AUFNR
JOIN "SAPHANADB"."SER05" AS s5 ON s5.PPAUFNR = a.AUFNR
JOIN "SAPHANADB"."OBJK" AS o ON o.OBKNR = s5.OBKNR
LEFT JOIN "SAPHANADB"."VBAK" AS v ON v.VBELN = a.KDAUF
WHERE a.PWERK = '3111' AND o.SERNR IS NOT NULL AND COALESCE(u.LOEKZ, '') <> 'X'
'@
# VIN per chassis (Planning, 2026-12-15): sales order serial number item 10 (SER02 + OBJK) → ZTSD002.SERNR2, plant 3111
# for SRM / SRV, 3091 for the rest. Sent with the plan / production orders; a chassis without a VIN row is left out.
$vinSql=@'
SELECT DISTINCT obj."SERNR" AS "Chassis", a."SERNR2" AS "VIN Number"
FROM "SAPHANADB"."SER02" s
JOIN "SAPHANADB"."OBJK" obj ON s."MANDT" = obj."MANDT" AND s."OBKNR" = obj."OBKNR"
LEFT JOIN "SAPHANADB"."ZTSD002" a ON a."MANDT" = obj."MANDT" AND a."SERNR" = obj."SERNR"
 AND a."WERKS" = CASE WHEN LEFT(UPPER(TRIM(obj."SERNR")), 3) IN ('SRM', 'SRV') THEN '3111' ELSE '3091' END
WHERE s."MANDT" = '800' AND s."POSNR" = '000010' AND a."SERNR2" IS NOT NULL AND a."SERNR2" <> ''
'@
$result=[ordered]@{ok=$false;at=(Get-Date).ToString('o');verifyOnly=[bool]$VerifyOnly;grRows=0;fgRows=0;giRows=0;uploaded=$false;message='';plannedRows=0;productionRows=0;vinRows=0;ordersUploaded=$false;ordersMessage=''}
$connection=$null
try{
  $sap=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'sap-settings.json') -Raw|ConvertFrom-Json
  $agent=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'agent-settings.json') -Raw|ConvertFrom-Json
  $password=Unprotect-Value $sap.passwordProtected
  $connection=New-Object System.Data.Odbc.OdbcConnection ('DRIVER={'+$sap.driver+'};SERVERNODE='+$sap.server+';UID='+(Odbc-Value $sap.user)+';PWD='+(Odbc-Value $password)+';')
  $password=$null
  $connection.Open()
  $receipts=Read-Rows $connection $receiptSql @(1)
  $gr=New-Object 'System.Collections.Generic.List[string]'; $fg=New-Object 'System.Collections.Generic.List[string]'
  foreach($r in $receipts){ if($r -match '^\[("[^"]*"),("[^"]*"),"",("[^"]*")\]$'){ $fg.Add('['+$matches[1]+','+$matches[2]+','+$matches[3]+']') } else { $gr.Add($r) } }
  $gi=Read-Rows $connection $giSql @(1)
  $result.grRows=$gr.Count; $result.fgRows=$fg.Count; $result.giRows=$gi.Count
  if($gr.Count -lt 1 -and $gi.Count -lt 1){throw 'SAP returned no GR or PGI rows; nothing was sent.'}
  $result.sampleGr=@($gr|Select-Object -Last 3); $result.sampleFg=@($fg|Select-Object -Last 3); $result.sampleGi=@($gi|Select-Object -First 3)
  if($VerifyOnly){$result.ok=$true;$result.message='Read-only check finished; nothing was sent.'}
  else{
    $body='{"source":"SAP HANA '+$sap.server+'","gr":['+($gr -join ',')+'],"fg":['+($fg -join ',')+'],"gi":['+($gi -join ',')+']}'
    $token=Unprotect-Value $agent.agentTokenProtected
    $uri=([Uri]$agent.siteUrl).GetLeftPart([UriPartial]::Authority)+'/api/sap-grgi'
    $response=Invoke-RestMethod -Method Post -Uri $uri -Headers @{Authorization='Bearer '+$token} -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 180
    $token=$null
    $result.ok=$true;$result.uploaded=$true;$result.message="Website saved $($response.chassis) chassis (GR $($response.gr), production finished $($response.fg), PGI $($response.gi))."
  }
  # Plan / Production orders: separate step, its own message; GR / GI above are already saved.
  try{
    $planned=Read-Rows $connection $plannedSql @(3,4,5)
    $production=Read-Rows $connection $productionSql @(3,4,5)
    $vins=@(); try{ $vins=Read-Rows $connection $vinSql @() }catch{ $result.vinMessage='VIN query failed: '+$_.Exception.Message }
    $result.plannedRows=$planned.Count; $result.productionRows=$production.Count; $result.vinRows=$vins.Count; $result.sampleVin=@($vins|Select-Object -First 3)
    $result.samplePlanned=@($planned|Select-Object -First 3); $result.sampleProduction=@($production|Select-Object -First 3)
    if($planned.Count -lt 1 -and $production.Count -lt 1){throw 'SAP returned no planned or production orders for plant 3111 linked to a chassis; nothing was sent.'}
    if($VerifyOnly){$result.ordersMessage='Read-only check finished; nothing was sent.'}
    else{
      $body='{"source":"SAP HANA '+$sap.server+'","planned":['+($planned -join ',')+'],"production":['+($production -join ',')+'],"vins":['+($vins -join ',')+']}'
      $token=Unprotect-Value $agent.agentTokenProtected
      $uri=([Uri]$agent.siteUrl).GetLeftPart([UriPartial]::Authority)+'/api/sap-orders'
      $response=Invoke-RestMethod -Method Post -Uri $uri -Headers @{Authorization='Bearer '+$token} -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 180
      $token=$null
      $result.ordersUploaded=$true;$result.ordersMessage="Website saved $($response.chassis) chassis (plan orders $($response.planned), production orders $($response.production), VIN $($response.vins))."
    }
  }catch{
    $result.ordersMessage='Plan / Production orders: '+$_.Exception.Message
  }
}catch{
  $result.message=$_.Exception.Message
}finally{
  if($connection){$connection.Dispose()}
  ($result|ConvertTo-Json -Depth 4)|Set-Content -LiteralPath $resultPath -Encoding UTF8
  $mutex.ReleaseMutex();$mutex.Dispose()
}
Get-Content -LiteralPath $resultPath
if(-not $result.ok){exit 1}
