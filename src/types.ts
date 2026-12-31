import type { Timestamp } from './lib/awsDbClient';

export const SUPER_ADMIN_EMAIL = 'rifnasarm29@gmail.com';
export const COMPANY_NAME = 'Ultra Aluminium Pvt Ltd';
export const DEFAULT_ASSIGNED_STAFF_NAME = 'Mamthooh';

export type UserRole = 'super_admin' | 'master_user' | 'manager' | 'asm' | 'operator' | 'viewer';
export type AccountStatus = 'active' | 'pending_approval' | 'suspended';
export type TwoFactorMethod = 'totp' | 'email_otp';
export type PrimaryAuthMethod = 'EMAIL' | 'AUTHENTICATOR';

export const REGION_CODES = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'] as const;
export type RegionCode = (typeof REGION_CODES)[number];

export type OrderSeries = 'PR' | 'NB';

export type OrderStatus =
  | 'draft'
  | 'confirmed_pending_admin'
  | 'sales_admin_confirmed'
  | 'processing'
  | 'ready_for_delivery'
  | 'dispatched'
  | 'delivered'
  | 'cancelled'
  | 'pending'
  | 'confirmed'
  | 'shipped';

export type CustomerOrderStatus =
  | 'submitted'
  | 'pending_review'
  | 'under_review'
  | 'approved'
  | 'pending_payment'
  | 'payment_confirmed'
  | 'processing'
  | 'production_warehouse'
  | 'ready_for_delivery'
  | 'dispatched'
  | 'completed'
  | 'rejected'
  | 'cancelled';

export const CUSTOMER_ORDER_STAGES: {
  key: CustomerOrderStatus;
  label: string;
  description: string;
  group: 'pending' | 'processing' | 'completed' | 'closed';
}[] = [
  { key: 'submitted', label: 'Submitted', description: 'Customer has submitted the order.', group: 'pending' },
  { key: 'pending_review', label: 'Pending Review', description: 'Awaiting Sales Executive verification.', group: 'pending' },
  { key: 'under_review', label: 'Under Review', description: 'Internal team is reviewing the order.', group: 'pending' },
  { key: 'approved', label: 'Approved', description: 'Order has been approved.', group: 'processing' },
  { key: 'pending_payment', label: 'Pending Payment', description: 'Payment clearance is required.', group: 'pending' },
  { key: 'payment_confirmed', label: 'Payment Confirmed', description: 'Payment has been verified.', group: 'processing' },
  { key: 'processing', label: 'Processing', description: 'Order is being processed.', group: 'processing' },
  { key: 'production_warehouse', label: 'Production / Warehouse', description: 'Order is under production or warehouse preparation.', group: 'processing' },
  { key: 'ready_for_delivery', label: 'Ready for Delivery', description: 'Order is ready for dispatch.', group: 'processing' },
  { key: 'dispatched', label: 'Dispatched', description: 'Goods have been dispatched.', group: 'processing' },
  { key: 'completed', label: 'Completed', description: 'Order has been completed.', group: 'completed' },
  { key: 'rejected', label: 'Rejected', description: 'Order has been rejected.', group: 'closed' },
  { key: 'cancelled', label: 'Cancelled', description: 'Order has been cancelled.', group: 'closed' },
];

export type OrderPriority = 'standard' | 'express' | 'urgent';

export type WeightUnit = 'kg/unit' | 'kg/bar' | 'kg/m';

export type OrderCategory =
  | 'Aluminium Extrusions'
  | 'Architectural Profiles'
  | 'Industrial Sections'
  | 'Sheets & Plates'
  | 'Hardware & Accessories'
  | 'Custom Fabrication'
  | 'Electronics'
  | 'Industrial'
  | 'Logistics'
  | 'Apparel'
  | 'Wholesale'
  | 'Software';

export type CurrencyCode = 'USD' | 'EUR' | 'GBP' | 'INR' | 'AED';

export type AuditAction =
  | 'USER_CREATED_2FA'
  | 'USER_SIGNUP_CREATED'
  | 'USER_ROLE_CHANGED'
  | 'USER_STATUS_CHANGED'
  | 'USER_2FA_RESET'
  | 'USER_DELETED'
  | 'AUTH_METHOD_CHANGED'
  | 'TOTP_RECOVERY_REBOUND'
  | 'SALES_ORDER_ACCESS_GRANTED'
  | 'SALES_ORDER_ACCESS_REVOKED'
  | 'CUSTOMER_ACCESS_GRANTED'
  | 'CUSTOMER_ACCESS_REVOKED'
  | 'ITEM_ACCESS_GRANTED'
  | 'ITEM_ACCESS_REVOKED'
  | 'STOCK_ACCESS_GRANTED'
  | 'STOCK_ACCESS_REVOKED'
  | 'ROLE_BULK_ACCESS_UPDATED'
  | 'REGION_ACCESS_UPDATED'
  | 'CUSTOMER_PORTAL_REGISTERED'
  | 'CUSTOMER_PORTAL_STATUS_CHANGED'
  | 'CUSTOMER_VERIFICATION_SOURCE_UPDATED'
  | 'CUSTOMER_ORDER_SUBMITTED'
  | 'CUSTOMER_ORDER_STATUS_UPDATED'
  | 'ITEM_CREATED'
  | 'ITEM_UPDATED'
  | 'ITEM_IMPORTED'
  | 'CONVERSION_CREATED'
  | 'CONVERSION_UPDATED'
  | 'CONVERSION_IMPORTED'
  | 'CUSTOMER_CREATED'
  | 'CUSTOMER_UPDATED'
  | 'CUSTOMER_IMPORTED'
  | 'STOCK_UPLOADED'
  | 'STOCK_ADJUSTED'
  | 'STOCK_RESERVED'
  | 'STOCK_RELEASED'
  | 'STOCK_DISPATCHED'
  | 'ORDER_CREATED'
  | 'ORDER_CONFIRMED_SE'
  | 'ORDER_CONFIRMED_ADMIN'
  | 'ORDER_DELIVERY_UPDATED'
  | 'ORDER_UPDATED'
  | 'ORDER_STATUS_CHANGED'
  | 'ORDER_DELETED'
  | 'OUTSTANDING_REPORT_UPLOADED'
  | 'OUTSTANDING_REPORT_PUBLISHED'
  | 'OUTSTANDING_REPORT_WITHDRAWN'
  | 'OUTSTANDING_MAPPING_UPDATED'
  | 'OUTSTANDING_SCHEMA_UPDATED';

export interface UserAccount {
  id: string;
  uid: string;
  email: string;
  username?: string;
  displayName: string;
  department: string;
  phone: string;
  role: UserRole;
  accountStatus: AccountStatus;
  authMethod?: PrimaryAuthMethod;
  authMethodChangedAt?: string;
  twoFactorVerified: boolean;
  twoFactorMethod: TwoFactorMethod;
  twoFactorEnrolledAt: Timestamp | null;
  twoFactorProofToken: string;
  canAccessSalesOrder?: boolean;
  salesOrderAccessUpdatedBy?: string;
  salesOrderAccessUpdatedAt?: string;
  canEditCustomerMaster?: boolean;
  customerMasterAccessUpdatedBy?: string;
  customerMasterAccessUpdatedAt?: string;
  canEditItemMaster?: boolean;
  itemMasterAccessUpdatedBy?: string;
  itemMasterAccessUpdatedAt?: string;
  canManageStock?: boolean;
  stockAccessUpdatedBy?: string;
  stockAccessUpdatedAt?: string;
  canManageOutstanding?: boolean;
  outstandingAccessUpdatedBy?: string;
  outstandingAccessUpdatedAt?: string;
  primaryRegion?: RegionCode | '';
  authorizedRegions?: RegionCode[];
  regionAccessUpdatedBy?: string;
  regionAccessUpdatedAt?: string;
  assignedAsmUid?: string;
  assignedAsmName?: string;
  lastControlledBy?: string;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export type ItemSeries = 'PR' | 'NB' | '';

export interface CustomerPortalAccount {
  customerAccountId: string;
  customerCode: string;
  customerName: string;
  companyName: string;
  email: string;
  emailVerified: boolean;
  phone: string;
  phoneVerified: boolean;
  preferredVerificationMethod: 'email_otp' | 'sms_otp';
  shippingAddress: string;
  region: RegionCode | string;
  assignedSalesExecUid: string;
  assignedSalesExecName: string;
  assignedSalesExecEmail: string;
  assignedAsmName: string;
  assignedAsmEmail: string;
  taxId?: string;
  emailAuthorized?: boolean;
  phoneAuthorized?: boolean;
  customerLoginStatus?: 'active' | 'inactive';
  accountStatus: 'pending_approval' | 'active' | 'suspended';
  masterMatchStatus: 'matched_authorized_contact' | 'matched_pending_verification' | 'manual_review';
  hasPassword?: boolean;
  hasTempPassword?: boolean;
  tempPasswordStatus?: 'active' | 'replaced';
  verifyChangedBy?: string;
  verifyChangedAt?: string;
  changeRequested?: boolean;
  changeRequestedAt?: string;
  activatedAt?: string;
  passwordUpdatedAt?: string;
  activationStatus?: 'not_sent' | 'pending_activation' | 'expired' | 'activated';
  onboardingStatus?: 'new' | 'invited' | 'verified' | 'active';
  activationExpiresAt?: string;
  activeInviteUrl?: string;
  createdAt: string;
  updatedAt: string;
  lastLoginAt?: string;
  statusUpdatedBy?: string;
  statusUpdatedAt?: string;
}

export interface CustomerPortalOrderLine {
  lineNumber: number;
  itemCode: string;
  itemName: string;
  sourceCode?: string;
  alumexCode?: string;
  swisstekCode?: string;
  series: OrderSeries;
  orderedQuantity: number;
  approvedQuantity: number;
  unitWeight: number;
  totalWeight: number;
}

export interface CustomerOrderStatusHistoryEntry {
  id: string;
  status: CustomerOrderStatus;
  label: string;
  remarks: string;
  updatedByName: string;
  updatedByRole: string;
  timestamp: string;
}

export interface CustomerPortalOrder {
  orderRef: string;
  customerAccountId: string;
  customerCode: string;
  customerName: string;
  companyName: string;
  customerEmail: string;
  customerPhone: string;
  region: string;
  assignedSalesExecUid: string;
  assignedSalesExecName: string;
  assignedSalesExecEmail: string;
  assignedAsmName: string;
  series: OrderSeries;
  lines: CustomerPortalOrderLine[];
  totalOrderedQuantity: number;
  totalApprovedQuantity: number;
  totalWeight: number;
  remarks: string;
  currentStatus: CustomerOrderStatus;
  statusRemarks: string;
  statusHistory: CustomerOrderStatusHistoryEntry[];
  internalOrderNumber?: string;
  internalOrderId?: string;
  isSuperUserTest?: boolean;
  orderTag?: 'SUPER USER TEST ORDER';
  testBadge?: 'SUPER USER TEST';
  testActorUid?: string;
  testActorEmail?: string;
  testActorName?: string;
  orderDate?: string;
  deliveryDate?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PortalNotification {
  id: string;
  audience: 'customer' | 'internal';
  customerAccountId?: string;
  region?: string;
  targetRole?: 'all' | 'operator' | 'asm' | 'manager' | 'super_admin';
  targetSalesExecEmail?: string;
  type:
    | 'registration'
    | 'account_activation'
    | 'order_submitted'
    | 'order_status_update'
    | 'payment_update'
    | 'dispatch_update'
    | 'review_required'
    | 'verification_change_request';
  title: string;
  message: string;
  relatedRef?: string;
  isRead: boolean;
  createdAt: string;
}

export interface PortalSecurityLog {
  id: string;
  eventType:
    | 'customer_registered'
    | 'otp_sent'
    | 'otp_verified'
    | 'otp_failed'
    | 'login_success'
    | 'login_failed'
    | 'login_locked'
    | 'logout'
    | 'password_reset'
    | 'contact_updated'
    | 'activation_link_generated'
    | 'activation_otp_failed'
    | 'account_activated'
    | 'auth_method_change_otp_sent'
    | 'auth_method_changed'
    | 'super_user_test_entered'
    | 'super_user_test_switched'
    | 'super_user_test_order_created'
    | 'super_user_test_order_deleted'
    | 'super_user_test_exited'
    | 'super_user_password_viewed'
    | 'unauthorized_access_blocked'
    | 'customer_status_changed'
    | 'order_submitted'
    | 'order_status_changed'
    | 'region_access_updated'
    | 'settings_updated'
    | 'verification_change_requested'
    | 'verification_source_updated';
  actorType: 'customer' | 'internal' | 'anonymous';
  actorId: string;
  actorLabel: string;
  ip: string;
  summary: string;
  timestamp: string;
}

export interface PortalSecuritySettings {
  portalEnabled: boolean;
  requireManualCustomerApproval: boolean;
  idleTimeoutMinutes: number;
  maxLoginAttempts: number;
  otpExpiryMinutes: number;
  publicPortalUrl?: string;
  updatedBy?: string;
  updatedAt?: string;
}

export interface ItemMasterRecord {
  id: string;
  itemCode: string;
  itemName?: string;
  description: string;
  unitWeight: number;
  weightUnit: WeightUnit;
  category: OrderCategory;
  itemSeries?: ItemSeries;
  productType?: string;
  colour?: string;
  lengthSize?: string;
  unitOfMeasurement?: string;
  alumexCode?: string;
  swisstekCode?: string;
  stockItemName?: string;
  isActive: boolean;
  createdBy: string;
  createdByEmail: string;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
  // Legacy optional field preserved only for historical item records
  defaultUnitPrice?: number;
}

export interface ItemImportHistoryRecord {
  id: string;
  importRefNumber: string;
  fileName: string;
  importedByUid: string;
  importedByName: string;
  importedByEmail: string;
  totalUploaded: number;
  importedCount: number;
  updatedCount?: number;
  unchangedCount?: number;
  unclassifiedCount?: number;
  existingCount: number;
  duplicateCount: number;
  invalidCount: number;
  status: 'completed' | 'partial' | 'failed';
  notes?: string;
  createdAt: Timestamp | null;
}

export interface ItemCodeConversionRecord {
  id: string;
  otherItemCode: string;
  otherItemDescription: string;
  ultraItemCode: string;
  ultraItemName: string;
  itemSeries: ItemSeries;
  isActive: boolean;
  createdBy: string;
  createdByEmail: string;
  updatedBy?: string;
  updatedByEmail?: string;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface ItemConversionImportHistoryRecord {
  id: string;
  importRefNumber: string;
  fileName: string;
  importedByUid: string;
  importedByName: string;
  importedByEmail: string;
  totalUploaded: number;
  importedCount: number;
  updatedCount: number;
  unchangedCount: number;
  duplicateCount: number;
  invalidCount: number;
  status: 'completed' | 'partial' | 'failed';
  notes?: string;
  createdAt: Timestamp | null;
}

export interface CustomerImportHistoryRecord {
  id: string;
  importRefNumber: string;
  fileName: string;
  importedByUid: string;
  importedByName: string;
  importedByEmail: string;
  totalUploaded: number;
  importedCount: number;
  updatedCount: number;
  unchangedCount: number;
  existingCount: number;
  duplicateCount: number;
  invalidCount: number;
  status: 'completed' | 'partial' | 'failed';
  notes?: string;
  createdAt: Timestamp | null;
}

export interface CustomerMasterRecord {
  id: string;
  dealerId: string;
  dealerName: string;
  region: string;
  mc: string;
  asm: string;
  cluster: string;
  createdDate: string;
  // Backward-compatible aliases & optional contact info
  customerCode: string;
  customerName: string;
  email: string;
  phone: string;
  address: string;
  taxId: string;
  // Additional staff-controlled Customer Portal & assignment fields (optional for backward compatibility)
  businessName?: string;
  assignedSalesExecUid?: string;
  assignedSalesExecName?: string;
  assignedSalesExecEmail?: string;
  customerLoginStatus?: 'active' | 'inactive';
  emailAuthorized?: boolean;
  phoneAuthorized?: boolean;
  isActive: boolean;
  createdBy: string;
  createdByEmail: string;
  updatedBy?: string;
  updatedByEmail?: string;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface OrderLineItem {
  id?: string;
  lineNumber: number;
  itemCode: string;
  itemName: string;
  quantity: number;
  masterWeight: number;
  totalWeight: number;
  sourceOtherItemCode?: string;
  // Legacy optional fields preserved only for historical records
  unitPrice?: number;
  lineTotal?: number;
  discountPercent?: number;
}

export interface OrderRecord {
  id: string;
  orderNumber: string;
  series?: OrderSeries;
  orderDate?: string;
  deliveryDate?: string;
  customerCode?: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  shippingAddress: string;
  salesExecutiveId?: string;
  salesExecutiveName?: string;
  narration?: string;
  itemSummary: string;
  category: string;
  lineItemCount?: number;
  quantity: number;
  totalWeight?: number;
  discountPercentage?: number;
  status: OrderStatus;
  isLocked?: boolean;
  priority: OrderPriority;
  notes: string;
  adminConfirmedBy?: string;
  adminConfirmedAt?: string;
  createdBy: string;
  createdByEmail: string;
  assignedTo: string;
  assignedStaffName?: string;
  specialTag?: string;
  convertShortStockToPr?: boolean;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
  // Legacy optional price/valuation fields preserved only for historical orders
  unitPrice?: number;
  totalOrderValue?: number;
  discountAmount?: number;
  finalOrderValue?: number;
  totalAmount?: number;
  currency?: CurrencyCode;
}

export interface AuditLogRecord {
  id: string;
  actorUid: string;
  actorEmail: string;
  actorName?: string;
  action: AuditAction;
  targetType: 'user' | 'order' | 'item' | 'customer' | 'conversion' | 'stock' | 'auth';
  targetId: string;
  summary: string;
  dealerId?: string;
  dealerName?: string;
  fieldModified?: string;
  previousValue?: string;
  updatedValue?: string;
  createdAt: Timestamp | null;
}

export type StockReservationStatus =
  | 'reserved'
  | 'partially_dispatched'
  | 'dispatched'
  | 'released'
  | 'cancelled';

export type StockMovementType =
  | 'excel_upload'
  | 'manual_adjustment'
  | 'order_reserved'
  | 'order_adjusted'
  | 'order_released'
  | 'order_dispatched';

export interface StockBalanceRecord {
  id: string;
  itemCode: string;
  itemName: string;
  physicalStock: number;
  reservedQuantity: number;
  availableStock: number;
  lowStockThreshold?: number;
  lastUpdatedDate: string;
  updatedBy: string;
  updatedByEmail: string;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface StockItemRecord {
  id: string;
  stockKey: string;
  normalizedName: string;
  itemName: string;
  grade: OrderSeries;
  linkedItemCode: string;
  verificationStatus: 'verified' | 'pending_verification';
  stockQty: number;
  reservedQty: number;
  availableQty: number;
  unit: string;
  weightKg: number;
  stockDate: string;
  lastUploadRef: string;
  updatedBy: string;
  updatedByEmail: string;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface StockReservationRecord {
  id: string;
  reservationId: string;
  orderId: string;
  orderNumber: string;
  customerCode: string;
  customerName: string;
  itemCode: string;
  itemName: string;
  stockKey?: string;
  stockItemName?: string;
  reservationDate: string;
  orderedQuantity: number;
  reservedQuantity: number;
  dispatchedQuantity: number;
  outstandingReservedQuantity: number;
  status: StockReservationStatus;
  createdBy: string;
  createdByEmail: string;
  updatedBy: string;
  updatedByEmail: string;
  createdAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface StockMovementRecord {
  id: string;
  movementType: StockMovementType;
  itemCode: string;
  itemName: string;
  previousPhysicalStock: number;
  newPhysicalStock: number;
  physicalDelta: number;
  previousReservedQuantity: number;
  newReservedQuantity: number;
  reservedDelta: number;
  previousAvailableStock: number;
  newAvailableStock: number;
  referenceType: 'upload' | 'order' | 'adjustment';
  referenceId: string;
  orderNumber?: string;
  customerName?: string;
  reason: string;
  actorUid: string;
  actorName?: string;
  actorEmail: string;
  createdAt: Timestamp | null;
}

export interface StockUploadHistoryRecord {
  id: string;
  uploadRefNumber: string;
  fileName: string;
  grade?: OrderSeries;
  stockDate?: string;
  uploadedByUid: string;
  uploadedByName: string;
  uploadedByEmail: string;
  totalUploaded: number;
  createdCount: number;
  updatedCount: number;
  unchangedCount: number;
  missingZeroedCount?: number;
  pendingVerificationCount?: number;
  wrongGradeSkippedCount?: number;
  duplicateCount: number;
  invalidCount: number;
  status: 'completed' | 'partial' | 'failed';
  notes?: string;
  createdAt: Timestamp | null;
}

export const FIELD_LIMITS = {
  displayNameMin: 2,
  displayNameMax: 100,
  departmentMin: 2,
  departmentMax: 80,
  phoneMax: 32,
  codeMin: 2,
  codeMax: 40,
  orderNumberMin: 4,
  orderNumberMax: 32,
  customerNameMin: 2,
  customerNameMax: 120,
  customerEmailMin: 3,
  customerEmailMax: 160,
  shippingAddressMin: 5,
  shippingAddressMax: 250,
  regionMax: 80,
  mcMax: 60,
  asmMax: 100,
  clusterMax: 80,
  itemSummaryMin: 2,
  itemSummaryMax: 200,
  narrationMax: 500,
  notesMax: 500,
  taxIdMax: 40,
  maxLineItems: 999,
  quantityMin: 0.01,
  quantityMax: 100000,
  summaryMax: 300,
} as const;

export const ORDER_CATEGORIES: OrderCategory[] = [
  'Aluminium Extrusions',
  'Architectural Profiles',
  'Industrial Sections',
  'Sheets & Plates',
  'Hardware & Accessories',
  'Custom Fabrication',
];

export const SALES_ORDER_STATUSES: OrderStatus[] = [
  'draft',
  'confirmed_pending_admin',
  'sales_admin_confirmed',
  'processing',
  'ready_for_delivery',
  'dispatched',
  'delivered',
  'cancelled',
];

export const LOCKED_ORDER_STATUSES: OrderStatus[] = [
  'sales_admin_confirmed',
  'processing',
  'ready_for_delivery',
  'dispatched',
  'delivered',
  'cancelled',
  'confirmed',
  'shipped',
];

export const TERMINAL_ORDER_STATUSES: OrderStatus[] = ['delivered', 'cancelled'];

export const SPECIAL_ORDER_TAGS: string[] = [
  'Urgent',
  'VIP Customer',
  'Project Order',
  'Custom Finish',
  'Bulk Dispatch',
  'Sample Order',
  'Rush Delivery',
  'Hold for Approval',
];

// ============================================================================
// Customer Outstanding Report (TOTAL_RECEIVABLE_V1) & Schema Version Control
// ============================================================================

export type OutstandingSchemaStatus = 'pending_verification' | 'approved' | 'deprecated';

export type OutstandingPublicationStatus =
  | 'draft_validated'
  | 'needs_review'
  | 'published'
  | 'superseded'
  | 'withdrawn'
  | 'rejected';

export type OutstandingInvoiceStatus = 'Current' | 'Overdue' | 'Paid' | 'Credit Balance';

export type OutstandingMatchMethod =
  | 'dealer_id'
  | 'customer_code'
  | 'admin_mapping'
  | 'exact_unique_name'
  | 'unmatched';

export type OutstandingMatchStatus = 'matched' | 'unmatched' | 'ambiguous';

export interface OutstandingCompatibilityNote {
  code: string;
  severity: 'error' | 'warning' | 'info';
  summary: string;
  proposedCorrection?: string;
}

export interface OutstandingSchemaVersionRecord {
  id: string;
  schemaVersion: string;
  formatId: string;
  formatName: string;
  module: string;
  sourceTemplate: string;
  sheetName: string;
  status: OutstandingSchemaStatus;
  isDefault: boolean;
  schemaDefinition: Record<string, unknown>;
  compatibilityNotes: OutstandingCompatibilityNote[];
  approvedByEmail?: string;
  approvedAt?: string | null;
  createdByEmail: string;
  createdAt: string;
  updatedAt: string;
}

export interface OutstandingInvoiceRecord {
  id: string;
  reportVersionId: string;
  rowIndex: number;
  monthGroupLabel: string;
  monthGroupDate: string | null;
  dealerId: string;
  customerCode: string;
  customerName: string; // Original JSON Col B customerName
  matchedCustomerAccountId: string;
  regionCode: string;
  assignedSalesExecUid: string;
  assignedSalesExecEmail: string;
  assignedSalesExecName: string;
  assignedAsmName: string;
  assignedAsmEmail: string;
  matchStatus: OutstandingMatchStatus;
  matchMethod: OutstandingMatchMethod;
  invoiceNumber: string; // Original JSON Col C invoiceNumber (text)
  invoiceDate: string | null; // ISO YYYY-MM-DD (derived from dd/mm/yyyy)
  invoiceDateRaw: string; // Preserved dd/mm/yyyy display
  deliveryDate: string | null; // Original JSON Col E
  deliveryDateRaw: string;
  pendingAmount: number; // Original JSON Col F
  collectionDateGivenBySalesTeam: string; // Original JSON Col G (free text)
  dueDate: string | null; // Original JSON Col H
  dueDateRaw: string;
  daysFromDeliveryDate: number | null; // Original JSON Col I
  creditPeriodDays: number | null; // Original JSON Col J
  salesPerson: string; // Original JSON Col K
  remarks: string; // Original JSON Col L
  collectedAmount: number | null; // Original JSON Col N
  difference: number; // Original JSON Col O (pendingAmount - collectedAmount)
  computedStatus: OutstandingInvoiceStatus;
  overdueAmount: number;
}

export interface OutstandingImportIssueRecord {
  id: string;
  reportVersionId: string;
  rowIndex: number;
  issueType:
    | 'schema_error'
    | 'missing_field'
    | 'duplicate_invoice'
    | 'unmatched_customer'
    | 'ambiguous_customer'
    | 'invalid_amount'
    | 'invalid_date'
    | 'reconciliation_mismatch';
  severity: 'error' | 'warning';
  invoiceNumber: string;
  sourceCustomerName: string;
  fieldName: string;
  message: string;
  resolved: boolean;
  resolutionNotes?: string;
  createdAt: string;
}

export interface OutstandingCustomerMappingRecord {
  id: string;
  sourceCustomerName: string;
  normalizedSourceName: string;
  dealerId: string;
  customerCode: string;
  customerName: string;
  notes: string;
  verifiedByEmail: string;
  verifiedAt: string;
  isActive: boolean;
}

export interface OutstandingReconciliationSummary {
  computedTotalPending: number;
  computedTotalCollected: number;
  computedTotalDifference: number;
  reportedFooterTotal: number | null;
  reportedFooterCollected: number | null;
  reportedShortSupply: number | null;
  reportedNonDelivery: number | null;
  reportedToBeReceived: number | null;
  reportedActualReceivable: number | null;
  reportedTotalReceivable: number | null;
  varianceAmount: number;
  reconciled: boolean;
  advisories: string[];
}

export interface OutstandingSidePanelData {
  monthlyTotals?: Array<{ label: string; value: number }>;
  reconciliation?: {
    actualReceivable?: number | null;
    shortSupply?: number | null;
    nonDelivery?: number | null;
    totalReceivable?: number | null;
  };
  ageingBuckets?: Array<{ label: string; amount?: number | null; count?: number | null }>;
  salesPersonWiseOutstanding?: Array<{ salesPerson: string; pendingAmount: number }>;
}

export interface OutstandingReportVersionSummary {
  id: string;
  versionNumber: number;
  schemaVersion: string;
  formatId: string;
  sourceFileName: string;
  companyName: string;
  reportPeriodLabel: string;
  reportRunDate: string | null;
  publicationStatus: OutstandingPublicationStatus;
  isLatestPublished: boolean;
  totalRows: number;
  matchedRows: number;
  unmatchedRows: number;
  duplicateInvoiceCount: number;
  invalidRowCount: number;
  totalPendingAmount: number;
  totalCollectedAmount: number;
  totalDifferenceAmount: number;
  reconciliationSummary: OutstandingReconciliationSummary;
  sidePanel: OutstandingSidePanelData;
  uploadedByEmail: string;
  uploadedByName: string;
  uploadedAt: string;
  publishedByEmail?: string;
  publishedByName?: string;
  publishedAt?: string | null;
  withdrawnByEmail?: string;
  withdrawnAt?: string | null;
  withdrawReason?: string;
}

export interface OutstandingAuditLogRecord {
  id: string;
  actorType: 'internal' | 'customer' | 'system';
  actorUserId: string;
  actorEmail: string;
  actorRole: string;
  action: string;
  reportVersionId: string;
  schemaVersion: string;
  targetCustomerCode: string;
  ipAddress: string;
  summary: string;
  details: Record<string, unknown>;
  occurredAt: string;
}

export interface CustomerOutstandingKpis {
  totalOutstandingBalance: number;
  totalPendingAmount: number;
  totalCollectedAmount: number;
  totalOverdueAmount: number;
  creditBalanceTotal: number;
  outstandingInvoiceCount: number;
  overdueInvoiceCount: number;
  paidInvoiceCount: number;
  latestReportDate: string | null;
  reportPeriodLabel: string;
  publishedAt: string | null;
}

export interface CustomerOutstandingResponse {
  hasPublishedReport: boolean;
  reportVersion: OutstandingReportVersionSummary | null;
  historicalVersions: Array<{
    id: string;
    versionNumber: number;
    reportPeriodLabel: string;
    reportRunDate: string | null;
    publishedAt: string | null;
    isLatestPublished: boolean;
  }>;
  customer: {
    customerCode: string;
    dealerId: string;
    customerName: string;
    companyName: string;
  };
  kpis: CustomerOutstandingKpis;
  invoices: OutstandingInvoiceRecord[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
}
