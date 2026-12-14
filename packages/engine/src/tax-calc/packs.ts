// Per-year tax parameter packs, ported unchanged from taxapp (params/<year>.json). A pack is data, never code.
// "verified" says which sections a person has checked against the cited source and when; a section missing from it is UNVERIFIED,
// and the app shows that on every page that uses the pack. Verified means the VALUES were read in the cited IRS document or statute; it
// does not mean the calculation applies every rule (see NOT_MODELED in assemble.ts).
// Adding a year: copy the nearest year, change every value from the IRS source, and list a section under "verified" only once checked.

export type Pack = Record<string, any> & { year: number; verified: Record<string, string> };

export const PACKS: Record<number, Pack> = {
  2025: {
    "year": 2025,
    "status": "UNVERIFIED - checked from memory; verify each value against the cited source before trusting",
    "sources": {
      "brackets_std_ltcg": "Rev. Proc. 2024-40, as amended by P.L. 119-21 (OBBBA) for the standard deduction",
      "tax_table": "Form 1040 instructions, Tax Table (taxable income < $100,000)"
    },
    "retirement": {
      "_sources": "IRC 72(t) 10% additional tax (Form 5329); IRC 223(b) HSA limits per Rev. Proc. 2024-25; IRC 4973 6% excise. UNVERIFIED.",
      "early_distribution_rate": 0.1,
      "hsa_excise_rate": 0.06,
      "hsa_limit": {
        "self": 4300,
        "family": 8550
      },
      "hsa_catchup": 1000
    },
    "standard_deduction": {
      "single": 15750,
      "mfj": 31500,
      "mfs": 15750,
      "hoh": 23625
    },
    "high_income": {
      "_sources": "NIIT: IRC 1411 (thresholds not indexed). Addl Medicare: IRC 3101(b)(2), Form 8959. SALT cap: IRC 164(b)(6) as amended by P.L. 119-21. Medical floor: IRC 213(a). Charity: IRC 170(b)(1)(G). UNVERIFIED.",
      "niit_rate": 0.038,
      "addl_medicare_rate": 0.009,
      "medicare_employee_rate": 0.0145,
      "addl_threshold": {
        "single": 200000,
        "hoh": 200000,
        "mfj": 250000,
        "mfs": 125000
      },
      "salt_cap": {
        "single": 40000,
        "hoh": 40000,
        "mfj": 40000,
        "mfs": 20000
      },
      "salt_phaseout_start": {
        "single": 500000,
        "hoh": 500000,
        "mfj": 500000,
        "mfs": 250000
      },
      "salt_phaseout_rate": 0.3,
      "salt_floor": {
        "single": 10000,
        "hoh": 10000,
        "mfj": 10000,
        "mfs": 5000
      },
      "mortgage_debt_limit": {
        "single": 750000,
        "hoh": 750000,
        "mfj": 750000,
        "mfs": 375000
      },
      "_mortgage_source": "IRC 163(h)(3)(F); Pub. 936 (post-12/15/2017 acquisition debt). Pre-12/16/2017 loans keep a $1M limit; not modeled.",
      "medical_agi_floor": 0.075,
      "charity_cash_agi_limit": 0.6,
      "charity_property_agi_limit": 0.3
    },
    "brackets": {
      "single": [
        [
          11925,
          0.1
        ],
        [
          48475,
          0.12
        ],
        [
          103350,
          0.22
        ],
        [
          197300,
          0.24
        ],
        [
          250525,
          0.32
        ],
        [
          626350,
          0.35
        ],
        [
          null,
          0.37
        ]
      ],
      "mfj": [
        [
          23850,
          0.1
        ],
        [
          96950,
          0.12
        ],
        [
          206700,
          0.22
        ],
        [
          394600,
          0.24
        ],
        [
          501050,
          0.32
        ],
        [
          751600,
          0.35
        ],
        [
          null,
          0.37
        ]
      ],
      "mfs": [
        [
          11925,
          0.1
        ],
        [
          48475,
          0.12
        ],
        [
          103350,
          0.22
        ],
        [
          197300,
          0.24
        ],
        [
          250525,
          0.32
        ],
        [
          375800,
          0.35
        ],
        [
          null,
          0.37
        ]
      ],
      "hoh": [
        [
          17000,
          0.1
        ],
        [
          64850,
          0.12
        ],
        [
          103350,
          0.22
        ],
        [
          197300,
          0.24
        ],
        [
          250500,
          0.32
        ],
        [
          626350,
          0.35
        ],
        [
          null,
          0.37
        ]
      ]
    },
    "ltcg": {
      "zero_rate_max": {
        "single": 48350,
        "mfj": 96700,
        "mfs": 48350,
        "hoh": 64750
      },
      "fifteen_rate_max": {
        "single": 533400,
        "mfj": 600050,
        "mfs": 300000,
        "hoh": 566700
      }
    },
    "credits": {
      "_sources": "IRC 24 as amended by P.L. 119-21 (OBBBA): $2,200 per qualifying child under 17, $500 other dependent, phase-out $50 per $1,000 (or fraction) of MAGI above the threshold. UNVERIFIED.",
      "ctc_per_child": 2200,
      "odc_per_dependent": 500,
      "phaseout_start": {
        "mfj": 400000,
        "single": 200000,
        "hoh": 200000,
        "mfs": 200000
      },
      "phaseout_step": 1000,
      "phaseout_per_step": 50
    },
    "self_employment": {
      "_sources": "IRC 1401 (12.4% social security + 2.9% Medicare), IRC 1402(a)(12) (92.35% factor), IRC 1402(b) / SSA 2025 wage base $176,100, IRC 164(f) (deduct half), Schedule SE minimum $400. UNVERIFIED.",
      "net_earnings_factor": 0.9235,
      "ss_rate": 0.124,
      "medicare_rate": 0.029,
      "ss_wage_base": 176100,
      "minimum_net_earnings": 400,
      "deductible_share": 0.5
    },
    "qbi": {
      "_sources": "IRC 199A; Form 8995 / 8995-A; Rev. Proc. 2024-40 (2025 threshold $197,300 single/HoH/MFS, $394,600 MFJ; phase-in range $50,000 / $100,000; the wider $75,000 / $150,000 range starts in 2026). UNVERIFIED.",
      "rate": 0.2,
      "threshold": {
        "single": 197300,
        "hoh": 197300,
        "mfs": 197300,
        "mfj": 394600
      },
      "phase_in_range": {
        "single": 50000,
        "hoh": 50000,
        "mfs": 50000,
        "mfj": 100000
      },
      "wage_share": 0.5,
      "wage_ubia_wage_share": 0.25,
      "wage_ubia_ubia_share": 0.025
    },
    "verified": {
    "brackets": "2026-12-14 read in Rev. Proc. 2024-40 section 2.01, Tables 1 to 4 (https://www.irs.gov/pub/irs-drop/rp-24-40.pdf); every rate and bound compared with this pack; also confirmed by every printed row of the 2025 Form 1040 Tax Table (tax-table.test.ts). P.L. 119-21 section 70101 changes rates only for years after 2025. Surviving spouse uses the joint table (Table 1).",
    "ltcg": "2026-12-14 read in Rev. Proc. 2024-40 section 2.03 (https://www.irs.gov/pub/irs-drop/rp-24-40.pdf), maximum zero rate and 15 percent rate amounts for each status; all eight amounts compared with this pack. No later change found for 2025.",
    "standard_deduction": "2026-12-14 Rev. Proc. 2024-40 section 2.15 gave 15,000 / 30,000 / 22,500, raised for 2025 by P.L. 119-21 section 70102 (IRC 63(c)(7)); the amounts here (15,750 single and separate, 31,500 joint, 23,625 head of household) are the ones printed under 2025 Changes in the Instructions for Form 1040 (2025), https://www.irs.gov/pub/irs-prior/i1040gi--2025.pdf. The extra amount for age 65 or older or blind is not in this pack.",
    "self_employment": "2026-12-14 all values read in IRS documents: Schedule SE (2025) lines 4a, 10, 11, 13 (92.35%, 12.4%, 2.9%, one-half deduction) and line 7 (2025 base 176,100) at https://www.irs.gov/pub/irs-prior/f1040sse--2025.pdf; the 400 minimum is IRC 1402(b)(2) and is tested after the 92.35% factor, as the code does. Not modeled: wages from tips (W-2 box 7), church employee income, statutory employees.",
    "qbi": "2026-12-14 Rev. Proc. 2024-40 section 3.27 (https://www.irs.gov/pub/irs-drop/rp-24-40.pdf): thresholds 394,600 joint and 197,300 others, phase-in ends 494,600 and 247,300, so ranges of 100,000 and 50,000; 20% and the wage and property limits are IRC 199A. P.L. 119-21 section 70105 widens the ranges and adds a minimum deduction only for years after 2025, so neither applies here. Not modeled: REIT dividends and publicly traded partnership income, multiple businesses with separate wage limits.",
    "retirement": "2026-12-14 4,300 self-only and 8,550 family: Rev. Proc. 2024-25 section 2.01 (https://www.irs.gov/pub/irs-drop/rp-24-25.pdf); catch-up 1,000: IRC 223(b)(3), not shared between spouses; 6% excise: IRC 4973 and Form 8889 instructions (2025); 10% early-distribution tax: IRC 72(t)(1) and Form 5329 instructions (2025). Not modeled: 25% SIMPLE IRA rate, spouses with separate self-only plans each having their own limit.",
    "credits": "2026-12-14 Schedule 8812 (2025) at https://www.irs.gov/pub/irs-prior/f1040s8--2025.pdf: 2,200 per child (line 5), 500 per other dependent (line 7), phase-out starting at 400,000 joint and 200,000 for every other status (line 8), reduced by 5% of each 1,000 step or part (lines 10 and 11, which is 50 per 1,000). Refundable part, the Social Security number rule and the dependent tests are not modeled.",
    "high_income": "2026-12-14 Instructions for Schedule A (2025), https://www.irs.gov/pub/irs-pdf/i1040sca.pdf: SALT cap 40,000 (20,000 separate), reduced above 500,000 (250,000 separate), floor 10,000 (5,000 separate), medical floor 7.5% of AGI; the 30% rate is Schedule A worksheet line 7. Instructions for Form 8960 (2025): NIIT 3.8% above 250,000 joint, 125,000 separate, 200,000 others. Instructions for Form 8959 (2025): 0.9% above the same joint and separate amounts and 200,000 others; Form 8959 line 21: regular Medicare 1.45%. Publication 936 (2025): 750,000 (375,000 separate) of acquisition debt. Publication 526 (2025): cash 60% of AGI, capital gain property 30% (within the 60% cap). Not modeled: debt from before 12/16/2017, the new 2026 itemized-deduction limits."
  }
  },
};
