/**
 * A second entity, outside payments and with a MUTABLE field. It is synthetic: it exists to check that
 * the derivation is not specific to the transaction entity.
 */
import { Policies, WriteInput } from './policy'

export type ShipmentStatus = 'accepted' | 'in_transit' | 'out_for_delivery' | 'delivered' | 'returned'

export interface Shipment {
  carrier: string
  trackingNumber: string
  weightGrams: number
  acceptedAt: number
  carrierUpdatedAt: number
  pickedUpAt: number | null
  signedBy: string | null
  status: ShipmentStatus
  estimatedDelivery: number
}

export const SHIPMENT_TABLE = 'shipment_data'

export const shipmentPolicies = {
  carrier: 'BUSINESS_KEY',
  trackingNumber: 'BUSINESS_KEY',
  weightGrams: 'IMMUTABLE',
  acceptedAt: 'IMMUTABLE',
  carrierUpdatedAt: 'MONOTONIC',
  pickedUpAt: 'SET_ONCE',
  signedBy: 'SET_ONCE',
  status: 'CONTROLLED_MUTABLE',
  estimatedDelivery: 'MUTABLE',
} as const satisfies Policies<Shipment>

export type ShipmentWrite = WriteInput<Shipment, typeof shipmentPolicies>

/** Every earlier status on the path is an allowed current status. delivered and returned are alternative ends. */
export const SHIPMENT_ALLOWED_FROM: Record<ShipmentStatus, readonly ShipmentStatus[]> = {
  accepted: [],
  in_transit: ['accepted'],
  out_for_delivery: ['accepted', 'in_transit'],
  delivered: ['accepted', 'in_transit', 'out_for_delivery'],
  returned: ['accepted', 'in_transit', 'out_for_delivery'],
}

export const SHIPMENT_DDL = `
DROP TABLE IF EXISTS ${SHIPMENT_TABLE} CASCADE;
CREATE TABLE ${SHIPMENT_TABLE} (
  id bigserial PRIMARY KEY,
  carrier text NOT NULL,
  tracking_number text NOT NULL,
  weight_grams bigint NOT NULL,
  accepted_at bigint NOT NULL,
  carrier_updated_at bigint NOT NULL,
  picked_up_at bigint,
  signed_by text,
  status text NOT NULL,
  estimated_delivery bigint NOT NULL
);`
