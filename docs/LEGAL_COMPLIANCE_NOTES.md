# RYVON Legal Compliance & Verification Reference Log

**Last Checked:** 2026-12-09  
**Jurisdiction Scope:** India two-wheeler rental operations (Indian residents and foreign visitors).  
**Important:** This document records official starting references consulted during software architecture design. It is **not formal legal advice**. Before enabling automated KYC or live commercial rentals, qualified Indian counsel and insurance underwriters must sign off on all unresolved items below.

---

## 1. Official Sources Checked (2026-12-09)

1. **UIDAI Aadhaar Paperless Offline e-KYC & Aadhaar Act**
   - References: `https://uidai.gov.in/en/aadhaar-paperless-offline-e-kyc` and `https://uidai.gov.in/en/aadhaar-act`
   - Recorded rules: Aadhaar Offline e-KYC XML / Offline Verification Seeking Entity (OVSE) workflows are strictly voluntary, purpose-limited, explicit-consent-based, and must never store raw 12-digit Aadhaar numbers or biometric copies in application tables.
   - Implementation decision: RYVON makes Aadhaar **non-mandatory**. Riders verify identity using Driving Licence / Passport + in-person handover checks. `AADHAAR_OFFLINE_XML` fails closed (`PROVIDER_UNAVAILABLE`) unless `AADHAAR_OVSE_ENABLED=true` and official OVSE certificates are configured. Raw 12-digit Aadhaar numbers are rejected at API validation.

2. **MeitY Digital Personal Data Protection (DPDP) Act, 2023 & DPDP Rules**
   - Reference: `https://www.meity.gov.in/documents/act-and-policies`
   - Status checked: DPDP Rules 2025 (G.S.R. 846(E)) were notified in November 2025 with phased compliance timelines.
   - Implementation decision: Explicit consent (`consentGiven`, `consentVersion`, `consentPurpose`, `consentedAt`), masked identifiers (`documentRefMasked`), private document vault outside public web directories, image EXIF/metadata stripping, access audit logging (`audit_logs`), finite `retentionUntil`, and user-initiated deletion (`DELETE /api/verification/documents/:id`).

3. **Central Motor Vehicles Rules, 1989 (CMVR) & Parivahan International Driving Permit Guidance**
   - References:
     - `https://upload.indiacode.nic.in/showfile?actid=AC_CEN_30_42_00009_198859_1517807326286&filename=Cmvr1989.pdf&type=rule`
     - `https://mparivahan.parivahan.gov.in/mstatic/english/dl-info-international.html`
   - Recorded rules: Foreign visitors generally require an original valid home-country driving licence with explicit motorcycle endorsement **plus** an accompanying International Driving Permit (IDP, e.g., 1949 Geneva Convention) and English translation where not issued in English, typically capped at 1 year under tourist status.
   - Implementation decision: Foreign licences are **never auto-approved**. Known matrix entries and unknown/unverified countries (`FOREIGN_RULES_UNKNOWN_OR_UNVERIFIED`) route strictly to `NEEDS_MANUAL_REVIEW` for staff inspection, and pickup staff must physically compare the rider against original documents (`inPersonIdMatched` in `HandoverChecklist`).

---

## 2. Unresolved Legal & Operational Questions Requiring Owner & Counsel Sign-Off

- [ ] **State RTO Rules & Self-Drive Rent-a-Motorcycle Licence**: Confirm commercial Rent-a-Motor-Cycle permit / black-on-yellow commercial plate registration per pickup hub state (`Karnataka`, `Goa`, `Himachal Pradesh`, `Delhi`, `Rajasthan`, `Uttarakhand`, etc.).
- [ ] **Country-by-Country Bilateral Recognition**: Verify with transport counsel whether non-1949-Convention countries (e.g., Germany `DE` under 1968 Vienna Convention) or digital/electronic IDPs are valid at local police checkpoints in each hub state.
- [ ] **Aadhaar OVSE Onboarding**: Decide whether to remain strictly Driving-Licence/Passport-only or apply for UIDAI OVSE registration before ever setting `AADHAAR_OVSE_ENABLED=true`.
- [ ] **DPDP Grievance Officer & Retention Window**: Finalize `DOCUMENT_RETENTION_DAYS` (currently defaulting to `90` days) and appoint a formal Data Protection / Grievance Officer email in public Privacy Notice.
- [ ] **Motor Insurance Underwriting Terms**: Verify commercial rental rider coverage, minimum rider age, excess liability caps, and security deposit forfeiture clauses in `RentalAgreementVersion` (`v2026.1`) with counsel and insurer.
- [ ] **Escrow / Refund Settlement Timeline Disclosures**: Align frontend/agreement wording with your live payment gateway settlement window (T+2 / 5–7 business days) instead of promising instant bank refunds.
