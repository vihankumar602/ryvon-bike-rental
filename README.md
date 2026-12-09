# RYVON — Smart Motorcycle & Scooter Rental Platform

Full-stack motorcycle rental platform built with **React 18 + Vite 5** (`src/`) and **Express + Prisma 6 + PostgreSQL** (`server/`), with serverless API support for Vercel (`api/`).

---

## Project Architecture

```text
.
├── api/                     # Vercel Serverless Function entrypoint (wraps server/src/app.js)
├── docs/                    # Deployment, operations & legal compliance documentation
│   ├── DEPLOYMENT_AND_OPERATIONS.md
│   └── LEGAL_COMPLIANCE_NOTES.md
├── public/                  # Canonical Vite static assets (/assets/images/...)
├── scripts/                 # Local development launcher (Vite + Express API)
├── server/                  # Express + Prisma + PostgreSQL backend
│   ├── prisma/              # Schema, migrations, seed scripts & catalog JSON
│   ├── scripts/             # Backend inspection & verification utilities
│   ├── src/
│   │   ├── adapters/        # Provider adapters (KYC, payments, notifications, vault storage)
│   │   ├── data/            # Server reference matrices (e.g., foreign licence rules)
│   │   ├── middleware/      # Auth, CSRF, rate limiting, request context, validation, errors
│   │   ├── routes/          # REST API routers (/api/auth, /api/bikes, /api/bookings, ...)
│   │   ├── schemas/         # Zod request validation schemas
│   │   ├── services/        # Transactional domain services (holds, bookings)
│   │   └── utils/           # Pricing, dates, TOTP MFA, audit, logging, error helpers
│   └── tests/               # Unit, auth, security & live PostgreSQL API test suites
├── src/                     # Active React + Vite frontend
│   ├── components/
│   │   ├── bikes/           # Fleet card, specs, simulators & charts
│   │   ├── build/           # Build My Ride AI planner view
│   │   ├── common/          # Shared Header, Footer, Route guards & UI primitives
│   │   ├── dashboard/       # Rider dashboard sub-navigation shell
│   │   ├── destinations/    # Destination components (e.g., RouteMap)
│   │   ├── modals/          # Application modal dialogs & ModalRoot
│   │   └── profile/         # Rider Profile overview grid, KYC vault & account security
│   ├── context/             # React contexts (Auth, Booking, Currency, Modal, Theme, Toast, Wishlist)
│   ├── data/                # Frontend catalog, destinations, extras & FAQs
│   ├── pages/               # Route-level page components
│   ├── styles/              # Stylesheets (style.css, urban-striker.css)
│   └── utils/               # API client, pricing/date/itinerary helpers & verification tests
├── index.html               # Vite SPA HTML entry
├── package.json             # Root frontend scripts & dependencies
├── vercel.json              # Vercel build & /api rewrite config
└── vite.config.js           # Vite bundler & local /api proxy config
```

### External Backups & Archived Legacy Directories
Legacy/duplicate folders (`assets/`, `pages/`, `VELORA BIKE RENTAL/`, `Ryvon Bike Rental neww/`), local `scratch/` `.ps1` scripts, and the prior deliverable ZIP were moved outside this active workspace so only canonical project files remain:
- Complete pre-organization backup: `..\Ryvon-Bike-NEWWW-Backup-2026-12-09`
- Legacy & scratch archive: `..\Ryvon-Legacy-Archives-2026-12-09`

---

## Development & Verification Commands

- **Start local full-stack dev (Vite + Express API)**:
  ```powershell
  npm run dev
  ```
- **Frontend production build**:
  ```powershell
  npm run build
  ```
- **Backend unit & PostgreSQL integration tests**:
  ```powershell
  npm --prefix server test
  ```

For full database setup, environment variables, and Vercel production instructions, see [docs/DEPLOYMENT_AND_OPERATIONS.md](./docs/DEPLOYMENT_AND_OPERATIONS.md).
