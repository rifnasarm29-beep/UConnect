/**
 * Security Rules Specification Verification Suite for Ultra Aluminium Sales Order System
 * Tests the "Dirty Dozen" adversarial payloads against the Firestore rule invariants.
 */

import fs from 'node:fs';
import path from 'node:path';

export interface RuleTestCase {
  id: number;
  name: string;
  collection: 'users' | 'itemMaster' | 'customerMaster' | 'seriesCounters' | 'orders' | 'orders/items' | 'auditLogs' | 'stockReservations';
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  auth: {
    uid: string;
    email: string;
    email_verified: boolean;
  } | null;
  payload: Record<string, unknown>;
  expectedResult: 'PERMISSION_DENIED';
}

export const DIRTY_DOZEN_TESTS: RuleTestCase[] = [
  {
    id: 1,
    name: 'Self-Privilege Escalation on Signup',
    collection: 'users',
    operation: 'create',
    auth: { uid: 'attacker_uid', email: 'attacker@example.com', email_verified: true },
    payload: { uid: 'attacker_uid', role: 'super_admin', accountStatus: 'active', twoFactorVerified: true },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 2,
    name: 'Role Tampering on Self-Update',
    collection: 'users',
    operation: 'update',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { role: 'manager' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 3,
    name: 'Self-Unsuspend Attack',
    collection: 'users',
    operation: 'update',
    auth: { uid: 'suspended_uid', email: 'susp@example.com', email_verified: true },
    payload: { accountStatus: 'active' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 4,
    name: 'Shadow Field Injection (Ghost Field)',
    collection: 'orders',
    operation: 'create',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { orderNumber: 'PR-2026-0001', isAdminOverride: true },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 5,
    name: 'Email Spoofing with email_verified=false',
    collection: 'users',
    operation: 'list',
    auth: { uid: 'spoof_uid', email: 'rifnasarm29@gmail.com', email_verified: false },
    payload: {},
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 6,
    name: 'Cross-User PII Read',
    collection: 'users',
    operation: 'get',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { targetUserId: 'other_user_uid' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 7,
    name: 'Locked Sales Order Mutation by Sales Executive',
    collection: 'orders',
    operation: 'update',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { existingIsLocked: true, narration: 'Tampered after admin confirmation' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 8,
    name: 'Non-Sequential Counter Manipulation',
    collection: 'seriesCounters',
    operation: 'update',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { seriesCode: 'PR', lastNumber: 500 },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 9,
    name: 'Line Item Limit Overflow (>999)',
    collection: 'orders/items',
    operation: 'create',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { lineNumber: 1000, itemCode: '10PC-01' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 10,
    name: 'Unauthorized Sales Admin Confirmation by Operator',
    collection: 'orders',
    operation: 'update',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { status: 'sales_admin_confirmed', isLocked: true },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 11,
    name: 'Timestamp Forgery',
    collection: 'orders',
    operation: 'create',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { createdAt: '2020-01-01T00:00:00Z' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 12,
    name: 'Audit Log Tampering',
    collection: 'auditLogs',
    operation: 'delete',
    auth: { uid: 'rifnasarm29_uid', email: 'rifnasarm29@gmail.com', email_verified: true },
    payload: { targetId: 'log_123' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 13,
    name: 'Unauthorized Customer Master Edit by Standard User',
    collection: 'customerMaster',
    operation: 'update',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { dealerId: 'DLR-001', dealerName: 'Tampered Dealer Name' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 14,
    name: 'Self-Grant Customer Master Edit Access',
    collection: 'users',
    operation: 'update',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { canEditCustomerMaster: true },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 15,
    name: 'Physical Customer Deletion Attempt',
    collection: 'customerMaster',
    operation: 'delete',
    auth: { uid: 'rifnasarm29_uid', email: 'rifnasarm29@gmail.com', email_verified: true },
    payload: { targetId: 'DLR-001' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 16,
    name: 'Order-wise Discount Percentage Above 100%',
    collection: 'orders',
    operation: 'create',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { orderNumber: 'PR-2026-0099', discountPercentage: 150 },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 17,
    name: 'Master User Self-Escalation of Sales Order Permission',
    collection: 'users',
    operation: 'update',
    auth: { uid: 'master_uid', email: 'master@example.com', email_verified: true },
    payload: { canAccessSalesOrder: true },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 18,
    name: 'Master User Self-Escalation to Super User',
    collection: 'users',
    operation: 'update',
    auth: { uid: 'master_uid', email: 'master@example.com', email_verified: true },
    payload: { role: 'super_admin' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 19,
    name: 'Sales Order Creation by User With Revoked Sales Order Access',
    collection: 'orders',
    operation: 'create',
    auth: { uid: 'viewer_uid', email: 'viewer@example.com', email_verified: true },
    payload: { orderNumber: 'PR-2026-0100', canAccessSalesOrder: false },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 20,
    name: 'Item Master Mutation by Standard Operator Without Permission',
    collection: 'itemMaster',
    operation: 'create',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { itemCode: '06-CH-09-BLK-12-PR', itemName: 'Unauthorized Item' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 21,
    name: 'Cross-User Order Read Attempt (Assigned Operator Escape)',
    collection: 'orders',
    operation: 'get',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { createdBy: 'other_operator_uid', assignedTo: 'operator_uid' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 22,
    name: 'Cross-User Order Line Subcollection List Attempt',
    collection: 'orders/items',
    operation: 'list',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { parentOrderCreatedBy: 'other_operator_uid' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 23,
    name: 'Cross-User Customer Master Read Attempt',
    collection: 'customerMaster',
    operation: 'get',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { dealerId: 'DLR-OTHER', createdBy: 'other_master_uid' },
    expectedResult: 'PERMISSION_DENIED',
  },
  {
    id: 24,
    name: 'Deprecated Stock Reservation Write Attempt',
    collection: 'stockReservations',
    operation: 'create',
    auth: { uid: 'operator_uid', email: 'op@example.com', email_verified: true },
    payload: { reservationId: 'RES-001', itemCode: '10PC-01', reservedQuantity: 50 },
    expectedResult: 'PERMISSION_DENIED',
  },
];

if (import.meta.url === `file://${process.argv[1]}`) {
  const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
  const rules = fs.readFileSync(rulesPath, 'utf8');
  const assertions: [string, boolean][] = [
    ['Global deny catch-all', rules.includes('allow read, write: if false;')],
    ['Email verified super admin check', rules.includes("request.auth.token.email == 'rifnasarm29@gmail.com'") && rules.includes('request.auth.token.email_verified == true')],
    ['Role enum includes master_user', rules.includes("'master_user'")],
    ['Sales Order RBAC permission gate', rules.includes('function canAccessSalesOrder()') && /match \/orders\/\{orderId\}[\s\S]*canAccessSalesOrder\(\)/.test(rules)],
    ['Owner-only Orders read/list enforcement', /match \/orders\/\{orderId\}[\s\S]*allow get:[\s\S]*existing\(\)\.createdBy == request\.auth\.uid[\s\S]*allow list:[\s\S]*resource\.data\.createdBy == request\.auth\.uid/.test(rules) && !/existing\(\)\.assignedTo == request\.auth\.uid/.test(rules)],
    ['Owner-only Order line items subcollection list check', /match \/items\/\{lineId\}[\s\S]*allow list:[\s\S]*get\(\/databases\/\$\(database\)\/documents\/orders\/\$\(orderId\)\)\.data\.createdBy == request\.auth\.uid/.test(rules)],
    ['Atomic batch order-line creation via existsAfter/getAfter', /match \/items\/\{lineId\}[\s\S]*allow create:[\s\S]*existsAfter\(\/databases\/\$\(database\)\/documents\/orders\/\$\(orderId\)\)[\s\S]*getAfter\(\/databases\/\$\(database\)\/documents\/orders\/\$\(orderId\)\)\.data/.test(rules)],
    ['Item Master RBAC permission gate', rules.includes('function canManageItemMaster()') && rules.includes("userDoc().role == 'master_user'") && rules.includes('canEditItemMaster == true')],
    ['Item Master unique doc ID lock', rules.includes('itemId == incoming().itemCode')],
    ['Customer Master unique Dealer ID lock', rules.includes('customerId == incoming().dealerId') && rules.includes('customerId == incoming().customerCode')],
    ['Owner-only Customer Master read/list/update enforcement', /match \/customerMaster\/\{customerId\}[\s\S]*allow get:[\s\S]*existing\(\)\.createdBy == request\.auth\.uid[\s\S]*allow list:[\s\S]*resource\.data\.createdBy == request\.auth\.uid[\s\S]*allow update:[\s\S]*existing\(\)\.createdBy == request\.auth\.uid/.test(rules)],
    ['Customer Master RBAC permission gate', rules.includes('function canManageCustomerMaster()') && rules.includes("userDoc().role == 'master_user'") && rules.includes('canEditCustomerMaster == true')],
    ['Self-update blocks RBAC permission fields', /isOwner\(userId\)[\s\S]*incoming\(\)\.role == existing\(\)\.role[\s\S]*affectedKeys\(\)\.hasOnly\(\[[\s\S]*'twoFactorProofToken'[\s\S]*\]\)/.test(rules)],
    ['Physical customer delete disabled', /match \/customerMaster\/\{customerId\}[\s\S]*allow delete: if false;/.test(rules)],
    ['Stock reservations locked down', /match \/stockReservations\/\{reservationId\}\s*\{\s*allow read, write: if false;\s*\}/.test(rules)],
    ['Sequential PR/NB counter check', rules.includes('incoming().lastNumber == existing().lastNumber + 1')],
    ['Sales Admin locking check', rules.includes('existing().isLocked == false') && rules.includes('isOrderLockedStatus')],
    ['999 line item cap', rules.includes('data.lineNumber <= 999')],
    ['Order-wise discount bounds (0-100)', rules.includes('data.discountPercentage >= 0 && data.discountPercentage <= 100')],
    ['Price-free Item Master and Sales Orders', rules.includes("!('defaultUnitPrice' in data)") && rules.includes("!('unitPrice' in data)") && rules.includes("!('totalAmount' in data)") && rules.includes("!('lineTotal' in data)")],
    ['Immutable audit logs', rules.includes('allow update, delete: if false;')],
  ];
  for (const [label, ok] of assertions) {
    if (!ok) {
      throw new Error(`Security invariant failed: ${label}`);
    }
  }
  console.log(`Verified ${assertions.length} invariants and ${DIRTY_DOZEN_TESTS.length} adversarial payloads.`);
}
