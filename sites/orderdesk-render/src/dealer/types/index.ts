export interface ScheduleItem {
  Chassis: string;
  Customer: string;
  Dealer?: string;
  Model: string;
  "Model Year": string;
  "Forecast Production Date": string;
  "Regent Production": string;
  "Request Delivery Date"?: string;
  Shipment?: string;
  "Transport Method"?: string;
  transportMethod?: string;
  transport_method?: string;
  "Price Date"?: string;
  "Order Received Date"?: string;
  "Signed Plans Received"?: string;
  "Purchase Order Sent"?: string;
  Vendor?: string;
  "PO Number"?: string;
  Index1: string;
  Rank1: string;
  Rank2: string;
}

export interface CampervanScheduleItem {
  _id?: string;
  chassisNumber?: string;
  customer?: string;
  dealer?: string;
  duration?: string;
  eurPartsEta?: string;
  eurPartsOrderDate?: string;
  forecastProductionDate?: string;
  latestEurPartsOrder?: string;
  latestLongtreePartsOrder?: string;
  latestVehicleOrder?: string;
  longtreePartsEta?: string;
  longtreePartsOrderDate?: string;
  model?: string;
  modelYear?: string;
  ModelYear?: string;
  year?: string;
  productionPlannedEndDate?: string;
  productionPlannedStartDate?: string;
  regentProduction?: string;
  rowNumber?: number;
  signedOrderReceived?: string;
  vehicle?: string;
  vehicleOrderDate?: string;
  vehiclePlannedEta?: string;
  vinNumber?: string;
  [key: string]: unknown;
}

export interface SpecPlan {
  [chassisNumber: string]: {
    "Plan File": string;
    "Spec File": string;
  };
}

export interface SpecPlanItem {
  plan?: string;
  spec?: string;
}

export interface DateTrackItem {
  "Chassis Number": string;
  "Material Received": string;
  "Production Start": string;
  "Quality Check": string;
  "Delivery Ready": string;
  "Left Port"?: string;
  "Received in Melbourne"?: string;
  "Dispatched from Factory"?: string;
  GRPURCHASEORDER?: string;
}

export interface DateTrack {
  [key: string]: DateTrackItem;
}
