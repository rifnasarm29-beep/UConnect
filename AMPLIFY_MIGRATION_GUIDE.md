# Ultra Aluminium CRM — AWS Amplify Gen 3 Managed PostgreSQL Guide

This repository now includes the complete **AWS Amplify Gen 3** configuration (`amplify.jsonc`), normalized **PostgreSQL 17** schema + **Row-Level Security (RLS)** migrations (`migrations/001`–`004`), typed **PostgREST Data API** client (`src/lib/amplifyDataClient.ts`), and **Better Auth** client (`src/lib/amplifyAuthClient.ts`).

> **Live Site Safety:** Nothing in your live AWS account has been modified automatically. Always deploy and test on a **`preview`** environment before cutting over **`production`**.

---

## 1. Environments (Development / Preview vs. Production)

| Environment | Purpose | Database & Auth | Env Vars |
| :--- | :--- | :--- | :--- |
| **Local** | Docker/Finch local Postgres 17 + Mailpit OTP catcher | Isolated local container | `VITE_APP_ENV=development` + local `hpk_v1.local` key |
| **Preview (`preview`)** | Staging verification with non-production test dealers | Dedicated Amplify Gen 3 Postgres 17 + Better Auth branch | `VITE_APP_ENV=preview`, preview `VITE_AMPLIFY_BACKEND_URL`, preview `VITE_AMPLIFY_PUBLISHABLE_KEY` |
| **Production (`production`)** | Live Ultra Aluminium CRM (`uconnect.amplify.app`) | Dedicated Amplify Gen 3 Postgres 17 + Better Auth branch | `VITE_APP_ENV=production`, prod `VITE_AMPLIFY_BACKEND_URL`, prod `VITE_AMPLIFY_PUBLISHABLE_KEY` |

---

## 2. Step-by-Step Deployment Commands

### A. Validate locally before pushing
```bash
npm run db:validate-migrations
npm run lint
npm run build
```

### B. Run locally against Amplify Gen 3 Docker backend (requires AWS CLI v2 + Docker/Finch)
```bash
aws amplifygen3 local run
```
Email OTP codes generated locally are captured by **Mailpit**.

### C. Deploy to **Preview** first (never skip!)
```bash
aws amplifygen3 deploy --env preview
```
Copy the preview **Backend URL** and **Publishable Key** into the preview environment variables:
- `VITE_APP_ENV=preview`
- `VITE_AMPLIFY_BACKEND_URL=https://<preview>.backend.amplify.app`
- `VITE_AMPLIFY_PUBLISHABLE_KEY=<preview-publishable-key>` *(publishable only — NEVER put DB passwords or SMTP/SMS secrets in `VITE_*`)*

### D. Configure Optional Server Secrets (per environment)
Set these on your server runtime (never in `VITE_*` or Git):
- `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` — outbound PDF/Excel emails & Email OTP
- `SMS_WEBHOOK_URL`, `SMS_WEBHOOK_TOKEN` — outbound Sri Lankan SMS OTP gateway / AWS SNS webhook
- `OTP_SIGNING_SECRET` — random 32+ character string

### E. Verify Preview (All 20 Checks)
1. Staff email/password + 2FA login
2. Customer OTP login (Email OTP via Better Auth + SMS OTP via webhook)
3. Unregistered customer displays exact message: `"Contact the company and get registered to become an Ultra Aluminium Dealer."`
4. Role-based access verified directly against PostgREST (`SUPERUSER`, `ADMIN`, `ASM`, `SALES EXECUTIVE`, `CUSTOMER`)
5. Seven-region (`R1`–`R7`) isolation enforced by PostgreSQL RLS
6. Customer master creation/editing
7. Item master creation/editing (`Ultra`, `Swisstek`, `Alumex`, `PR`/`NB`)
8. Excel import and duplicate prevention
9. Item alias conversion (`item_aliases`)
10. PR continuous order numbering (`create_sales_order` RPC)
11. NB continuous order numbering (concurrent requests produce no duplicates)
12. Orders exceeding available stock save cleanly with **no stock reservation**
13. Order-wise discount persistence
14. PDF generation (`jspdf`) & Excel generation (`exceljs`)
15. Email delivery logging (`email_logs`)
16. Delivery tracking (`deliveries` + `delivery_status_history`)
17. Customer Portal restricted strictly to own account/orders
18. Dashboard KPIs and reporting
19. Direct RLS penetration check (`anon` denied on all business tables; non-superuser cannot edit `account_status`, `activity_logs`, or other regions)
20. Data persistence after logout and redeployment

### F. Production Cutover (Only After Preview Passes)
1. Verify automated PostgreSQL backups / point-in-time recovery are enabled in Amplify Gen 3 Console.
2. Push reviewed code to `main` and deploy:
   ```bash
   aws amplifygen3 deploy --env production
   ```
3. Set `VITE_APP_ENV=production`, prod `VITE_AMPLIFY_BACKEND_URL`, and prod `VITE_AMPLIFY_PUBLISHABLE_KEY` in Amplify Console.
4. Keep `apprunner.yaml` intact only as a fallback reference until production verification finishes, then remove it if you no longer use Aurora `database-1`.
