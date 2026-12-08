// 海运: has the van reached Melbourne port? (Planning, 2026-12-08). Only from the Dealer Portal Shipment data
// (tmssystem "Vessel movements & ETA", already parsed per chassis into row.live.ship) — every vessel there sails to
// Melbourne (etaArrivalMelbourne). Longtree's own arrival date is not used: it does not say which port.
//   melbourne  the vessel has arrived in Melbourne; the container has no 3111 GR yet (waiting to be received)
//   received   the container has its 3111 GR at Melbourne
//   overdue    the Melbourne ETA has passed and the Shipment data does not show the vessel as arrived yet
//   onWater    on its way, Melbourne ETA known
//   unknown    a Shipment record without an ETA ("Needs review" and the like)
//   none       no Shipment record for this chassis
export function portStatus(ship, today) {
  if (!ship) return { code: 'none', zh: '没有 Shipment 记录', en: 'No shipment record' };
  const eta = ship.eta || '';
  if (ship.containerGr) return { code: 'received', zh: '已到墨尔本 · 已收货', en: 'In Melbourne · received', eta, at: ship.containerGr };
  if (ship.arrived) return { code: 'melbourne', zh: '已到墨尔本港 · 等收货', en: 'At Melbourne port · awaiting GR', eta };
  if (eta && today && eta < today) return { code: 'overdue', zh: 'ETA 已过 · 未确认到港', en: 'ETA passed · not confirmed', eta };
  if (eta) return { code: 'onWater', zh: '海上 · 未到墨尔本', en: 'At sea', eta };
  return { code: 'unknown', zh: `未确认 · ${ship.vesselStatus || ship.containerStatus || '无 ETA'}`, en: `Unconfirmed · ${ship.vesselStatus || ship.containerStatus || 'no ETA'}`, eta: '' };
}
