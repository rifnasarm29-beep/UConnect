# Security Specification: Ultra Aluminium Pvt Ltd — Sales Order Management System

## 1. Data Invariants
1. **Super User & Delegated Role Authority**: `rifnasarm29@gmail.com` with `request.auth.token.email_verified == true` holds Super User privileges (`isSuperAdmin()`). Users promoted to `manager` act as delegated Sales Administrators for orders they own.
2. **No Self-Escalation**: Regular users creating `/users/{userId}` can only self-assign `role` in `['operator', 'viewer']`, `accountStatus == 'active'`, and `twoFactorVerified == true`, without admin/master/stock privileges.
3. **Owner-Only Data Isolation**:
   - `/users/{userId}` is readable only by `isOwner(userId)` or `isSuperAdmin()`.
   - `/orders/{orderId}` and `/orders/{orderId}/items/{lineId}` are readable (`get`, `list`) and mutable only by the owning creator (`createdBy == request.auth.uid`) or `isSuperAdmin()`, removing cross-user `assignedTo` and cross-user `isSalesAdmin()` escapes.
   - `/customerMaster/{customerId}` is readable (`get`, `list`) and mutable only by the owning creator (`createdBy == request.auth.uid` with Customer Master / Sales Order permission) or `isSuperAdmin()`.
   - `/auditLogs/{logId}`, `/itemImportHistory/{importId}`, `/itemConversionImportHistory/{importId}`, `/customerImportHistory/{importId}`, `/stockMovements/{movementId}`, and `/stockUploadHistory/{uploadId}` are readable (`get`, `list`) only by the owning actor/uploader (`actorUid`/`importedByUid`/`uploadedByUid == request.auth.uid`) or `isSuperAdmin()`.
4. **Master Data Uniqueness & Price-Free Schema**:
   - `/itemMaster/{itemId}` enforces unique uppercase document ID (`itemId == incoming().itemCode`), rejects legacy price fields (`!('defaultUnitPrice' in data)`), and allows updates only by the creator (`createdBy == request.auth.uid` with `canManageItemMaster()`) or `isSuperAdmin()`.
   - `/customerMaster/{customerId}` enforces unique Dealer ID (`customerId == incoming().dealerId == incoming().customerCode`). Physical customer deletion is strictly forbidden (`allow delete: if false`). Regular users cannot modify their own `canEditCustomerMaster` field.
5. **Sequential PR / NB Numbering**: `/seriesCounters/{seriesCode}` (`PR` or `NB`) requires monotonic increments (`incoming().lastNumber == existing().lastNumber + 1`) inside Firestore transactions, preventing duplicate or skipped serial numbers.
6. **Sales Admin Order Locking**: Once an order reaches `sales_admin_confirmed` (`isLocked == true`) or any downstream fulfillment status (`processing`, `ready_for_delivery`, `dispatched`, `delivered`, `cancelled`), Sales Executives (`operator`) are strictly blocked by Firestore rules from updating the order header or `/orders/{orderId}/items/{lineId}` subcollection.
7. **Atomic Batching & Bounded Line Items (1–999)**: `/orders/{orderId}/items/{lineId}` uses `existsAfter()` / `getAfter()` on `create` so an order header and its initial lines can commit atomically in a single `writeBatch`, enforces `lineNumber >= 1 && lineNumber <= 999`, enforces price-free lines (`!('unitPrice' in data)` and `!('lineTotal' in data)`), and checks parent ownership via `get()` on `list`, `get`, `update`, and `delete`.
8. **Stock Reservation Lockout & Immutable Audit Logs**: `/stockReservations/{reservationId}` is locked down (`allow read, write: if false`). `/auditLogs/{logId}` entries cannot be updated or deleted by any client.

## 2. Adversarial Payloads Covered
1. **Self-Privilege Escalation on Signup**: Regular user creates `/users/{uid}` with `role: "super_admin"` -> `PERMISSION_DENIED`.
2. **Role Tampering on Self-Update**: Existing operator updates `/users/{uid}` changing `role` to `"manager"` -> `PERMISSION_DENIED`.
3. **Self-Unsuspend Attack**: Suspended user updates `/users/{uid}` changing `accountStatus` to `"active"` -> `PERMISSION_DENIED`.
4. **Shadow Field Injection ("Ghost Field")**: User creates sales order or item master with extra undocumented key `isAdminOverride: true` -> `PERMISSION_DENIED`.
5. **Email Spoofing (Unverified Email)**: Token has `email: "rifnasarm29@gmail.com"` with `email_verified: false` -> `PERMISSION_DENIED`.
6. **Cross-User PII Read**: Non-admin user calls `getDoc(doc(db, "users", otherUid))` or `getDocs(collection(db, "users"))` -> `PERMISSION_DENIED`.
7. **Locked Sales Order Mutation by SE**: Sales Executive attempts to edit header or line items of an order with `isLocked: true` or `status: "sales_admin_confirmed"` -> `PERMISSION_DENIED`.
8. **Non-Sequential Counter Manipulation**: User attempts to set `/seriesCounters/PR` `lastNumber` backwards or jump by +10 -> `PERMISSION_DENIED`.
9. **Line Item Limit Overflow (>999)**: User attempts to insert a line item with `lineNumber: 1000` -> `PERMISSION_DENIED`.
10. **Unauthorized Delivery Date / Admin Confirmation by Operator**: Non-admin Sales Executive tries to update `status` to `sales_admin_confirmed` or set `isLocked: true` -> `PERMISSION_DENIED`.
11. **Timestamp Forgery**: Client attempts to create a sales order or master record with backdated `createdAt` not equal to `request.time` -> `PERMISSION_DENIED`.
12. **Audit Log Tampering**: User attempts to update or delete an existing `/auditLogs/{logId}` document -> `PERMISSION_DENIED`.
13. **Cross-User Order & Subcollection Read/Write**: Non-super-admin attempts to list/get/update another user's `/orders/{orderId}` or `/orders/{orderId}/items/{lineId}` (even if `assignedTo == request.auth.uid`) -> `PERMISSION_DENIED`.
14. **Cross-User Customer Master Read/Write**: Non-super-admin attempts to read/update another user's `/customerMaster/{customerId}` -> `PERMISSION_DENIED`.
15. **Deprecated Stock Reservation Access**: Any client attempts to read or write `/stockReservations/{reservationId}` -> `PERMISSION_DENIED`.
