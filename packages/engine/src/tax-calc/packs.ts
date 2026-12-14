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
          "standard_deduction": "2026-12-14 Rev. Proc. 2024-40 section 2.15 gave 15,000 / 30,000 / 22,500, raised for 2025 by P.L. 119-21 section 70102 (IRC 63(c)(7)); the amounts here (15,750 single and separate, 31,500 joint, 23,625 head of household) are the ones printed under 2025 Changes in the Instructions for Form 1040 (2025), https://www.irs.gov/pub/irs-prior/i1040gi--2025.pdf. The extra amount for age 65 or older or blind is in the aged_blind section.",
          "self_employment": "2026-12-14 all values read in IRS documents: Schedule SE (2025) lines 4a, 10, 11, 13 (92.35%, 12.4%, 2.9%, one-half deduction) and line 7 (2025 base 176,100) at https://www.irs.gov/pub/irs-prior/f1040sse--2025.pdf; the 400 minimum is IRC 1402(b)(2) and is tested after the 92.35% factor, as the code does. Not modeled: wages from tips (W-2 box 7), church employee income, statutory employees.",
          "qbi": "2026-12-14 Rev. Proc. 2024-40 section 3.27 (https://www.irs.gov/pub/irs-drop/rp-24-40.pdf): thresholds 394,600 joint and 197,300 others, phase-in ends 494,600 and 247,300, so ranges of 100,000 and 50,000; 20% and the wage and property limits are IRC 199A. P.L. 119-21 section 70105 widens the ranges and adds a minimum deduction only for years after 2025, so neither applies here. Not modeled: REIT dividends and publicly traded partnership income, multiple businesses with separate wage limits.",
          "retirement": "2026-12-14 4,300 self-only and 8,550 family: Rev. Proc. 2024-25 section 2.01 (https://www.irs.gov/pub/irs-drop/rp-24-25.pdf); catch-up 1,000: IRC 223(b)(3), not shared between spouses; 6% excise: IRC 4973 and Form 8889 instructions (2025); 10% early-distribution tax: IRC 72(t)(1) and Form 5329 instructions (2025). Not modeled: 25% SIMPLE IRA rate, spouses with separate self-only plans each having their own limit.",
          "credits": "2026-12-14 Schedule 8812 (2025) at https://www.irs.gov/pub/irs-prior/f1040s8--2025.pdf: 2,200 per child (line 5), 500 per other dependent (line 7), phase-out starting at 400,000 joint and 200,000 for every other status (line 8), reduced by 5% of each 1,000 step or part (lines 10 and 11, which is 50 per 1,000). Refundable part, the Social Security number rule and the dependent tests are not modeled.",
          "high_income": "2026-12-14 Instructions for Schedule A (2025), https://www.irs.gov/pub/irs-pdf/i1040sca.pdf: SALT cap 40,000 (20,000 separate), reduced above 500,000 (250,000 separate), floor 10,000 (5,000 separate), medical floor 7.5% of AGI; the 30% rate is Schedule A worksheet line 7. Instructions for Form 8960 (2025): NIIT 3.8% above 250,000 joint, 125,000 separate, 200,000 others. Instructions for Form 8959 (2025): 0.9% above the same joint and separate amounts and 200,000 others; Form 8959 line 21: regular Medicare 1.45%. Publication 936 (2025): 750,000 (375,000 separate) of acquisition debt. Publication 526 (2025): cash 60% of AGI, capital gain property 30% (within the 60% cap). Not modeled: debt from before 12/16/2017, the new 2026 itemized-deduction limits.",
          "aged_blind": "2026-12-14 Rev. Proc. 2024-40 section 3.15(2) and (3) (https://www.irs.gov/pub/irs-drop/rp-24-40.pdf): 1,600 per condition for a married person, 2,000 if unmarried and not a surviving spouse; a dependent's basic amount is at most the greater of 1,350 or 450 plus earned income. Both match the chart and Worksheet for Dependents in the Instructions for Form 1040 (2025), https://www.irs.gov/pub/irs-prior/i1040gi--2025.pdf.",
      "sch1a": "2026-12-14 every amount, limit, threshold and rate was read on Schedule 1-A (Form 1040) 2025, https://www.irs.gov/pub/irs-prior/f1040s1a--2025.pdf: tips 25,000; overtime 12,500 (25,000 joint); loan interest 10,000; seniors 6,000; thresholds 150,000 / 300,000, 100,000 / 200,000, 75,000 / 150,000; 100, 200 per 1,000 and 6%; rounding down for tips and overtime, up for loan interest; the total goes on Form 1040 line 13b. Rules for who qualifies are in the Instructions for Form 1040 (2025), Schedule 1-A pages."
      },
      "aged_blind": {
          "_sources": "IRC 63(f), 63(c)(5): amounts from Rev. Proc. 2024-40 section 3.15 and the Standard Deduction Chart and Worksheet for Dependents in the 2025 Form 1040 instructions.",
          "married_amount": 1600,
          "unmarried_amount": 2000,
          "dependent_minimum": 1350,
          "dependent_earned_add": 450
      },
      "sch1a": {
          "_sources": "IRC 224 (tips), 225 (overtime), 163(h)(4) (passenger vehicle loan interest), 151(d)(5)(C) (seniors), as added by P.L. 119-21; the amounts and limits are the ones printed on Schedule 1-A (Form 1040), tax years 2025 to 2028.",
          "tips_max": 25000,
          "overtime_max": 12500,
          "overtime_max_joint": 25000,
          "tips_overtime_threshold": 150000,
          "tips_overtime_threshold_joint": 300000,
          "tips_overtime_per_thousand": 100,
          "vehicle_max": 10000,
          "vehicle_threshold": 100000,
          "vehicle_threshold_joint": 200000,
          "vehicle_per_thousand": 200,
          "senior_amount": 6000,
          "senior_threshold": 75000,
          "senior_threshold_joint": 150000,
          "senior_rate": 0.06
      }
  },
  2026: {
      "year": 2026,
      "status": "PROVISIONAL - built from Rev. Proc. 2025-32, the Internal Revenue Code and the IRS early-release drafts of the 2026 forms and instructions (posted 11/24/2026 to 12/10/2026); the IRS says drafts may change, so re-check when the final instructions are released",
      "sources": {
          "brackets_std_ltcg": "Rev. Proc. 2025-32 (sections 4.01, 4.03, 4.14, 4.26) and IRC 63(c)(7) as amended by P.L. 119-21",
          "tax_table": "Instructions for Form 1040 (2026), early release draft, 2026 Tax Table (every printed row is a test)"
      },
      "retirement": {
          "_sources": "IRC 72(t) 10% additional tax (Form 5329); IRC 223(b) HSA limits per Rev. Proc. 2024-25; IRC 4973 6% excise. UNVERIFIED.",
          "early_distribution_rate": 0.1,
          "hsa_excise_rate": 0.06,
          "hsa_limit": {
              "self": 4400,
              "family": 8750
          },
          "hsa_catchup": 1000
      },
      "standard_deduction": {
          "single": 16100,
          "mfj": 32200,
          "mfs": 16100,
          "hoh": 24150
      },
      "high_income": {
          "_sources": "NIIT: IRC 1411 (thresholds not indexed). Addl Medicare: IRC 3101(b)(2), Form 8959. SALT cap: IRC 164(b)(6) as amended by P.L. 119-21. Medical floor: IRC 213(a). Charity: IRC 170(b)(1)(G). UNVERIFIED. 2026 SALT cap 40,400 and threshold 505,000: IRC 164(b)(7). Other limits carried from 2025. UNVERIFIED against the 2026 Schedule A and Forms 8959 and 8960 instructions.",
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
              "single": 40400,
              "hoh": 40400,
              "mfj": 40400,
              "mfs": 20200
          },
          "salt_phaseout_start": {
              "single": 505000,
              "hoh": 505000,
              "mfj": 505000,
              "mfs": 252500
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
                  12400,
                  0.1
              ],
              [
                  50400,
                  0.12
              ],
              [
                  105700,
                  0.22
              ],
              [
                  201775,
                  0.24
              ],
              [
                  256225,
                  0.32
              ],
              [
                  640600,
                  0.35
              ],
              [
                  null,
                  0.37
              ]
          ],
          "mfj": [
              [
                  24800,
                  0.1
              ],
              [
                  100800,
                  0.12
              ],
              [
                  211400,
                  0.22
              ],
              [
                  403550,
                  0.24
              ],
              [
                  512450,
                  0.32
              ],
              [
                  768700,
                  0.35
              ],
              [
                  null,
                  0.37
              ]
          ],
          "mfs": [
              [
                  12400,
                  0.1
              ],
              [
                  50400,
                  0.12
              ],
              [
                  105700,
                  0.22
              ],
              [
                  201775,
                  0.24
              ],
              [
                  256225,
                  0.32
              ],
              [
                  384350,
                  0.35
              ],
              [
                  null,
                  0.37
              ]
          ],
          "hoh": [
              [
                  17700,
                  0.1
              ],
              [
                  67450,
                  0.12
              ],
              [
                  105700,
                  0.22
              ],
              [
                  201750,
                  0.24
              ],
              [
                  256200,
                  0.32
              ],
              [
                  640600,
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
              "single": 49450,
              "mfj": 98900,
              "mfs": 49450,
              "hoh": 66200
          },
          "fifteen_rate_max": {
              "single": 545500,
              "mfj": 613700,
              "mfs": 306850,
              "hoh": 579600
          }
      },
      "credits": {
          "_sources": "IRC 24: 2,200 per child and 1,700 refundable part for 2026 (Rev. Proc. 2025-32 section 4.05); 500 other dependent and the 400,000 / 200,000 phase-out are statutory. UNVERIFIED against the 2026 Schedule 8812.",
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
          "ss_wage_base": 184500,
          "minimum_net_earnings": 400,
          "deductible_share": 0.5
      },
      "qbi": {
          "_sources": "IRC 199A; Rev. Proc. 2025-32 section 4.26 (thresholds 403,500 joint, 201,775 separate, 201,750 others; ranges end 553,500 / 276,775 / 276,750); P.L. 119-21 section 70105 widens the range to 75,000 / 150,000 for years after 2025. The new minimum deduction of 400 is not modeled.",
          "rate": 0.2,
          "threshold": {
              "single": 201750,
              "hoh": 201750,
              "mfs": 201775,
              "mfj": 403500
          },
          "phase_in_range": {
              "single": 75000,
              "hoh": 75000,
              "mfs": 75000,
              "mfj": 150000
          },
          "wage_share": 0.5,
          "wage_ubia_wage_share": 0.25,
          "wage_ubia_ubia_share": 0.025
      },
      "law_2026": {
        "_sources": "Rules that start with tax year 2026 (P.L. 119-21): 0.5% of AGI floor on itemized charity (IRC 170(b)(1)(I)); charitable deduction of 1,000 (2,000 joint) for people who do not itemize (IRC 170(p)); qualified mortgage insurance premiums as interest with a 10% reduction per 1,000 (500 separate) of AGI over 100,000 (50,000) (IRC 163(h)(3)(E)); limit on the tax value of itemized deductions at the 37% bracket (IRC 68; 5.4% as in the IRS worksheet, the statute says 2/37). The 400 minimum QBI deduction (IRC 199A(i)) applies when qbi.active.<who> says the person materially participates and the income of those businesses is at least 1,000 (Form 8995 line 16).",
        "charity_floor": 0.005,
        "nonitemizer_charity": 1000,
        "nonitemizer_charity_joint": 2000,
        "mip_threshold": 100000,
        "mip_threshold_mfs": 50000,
        "mip_step": 1000,
        "mip_step_mfs": 500,
        "mip_step_pct": 0.1,
        "itemized_reduction_rate": 0.054,
        "qbi_minimum": 400,
        "qbi_minimum_threshold": 1000
      },
      "verified": {
          "brackets": "2026-12-14 read in Rev. Proc. 2025-32 section 4.01, Tables 1 to 4 (https://www.irs.gov/pub/irs-drop/rp-25-32.pdf): every bound for the four statuses entered from the tables; rates 10/12/22/24/32/35/37 unchanged. Surviving spouse uses Table 1. Also confirmed by every printed row (2,062 for each of four statuses) of the 2026 Tax Table in the early-release draft Instructions for Form 1040 (2026), https://www.irs.gov/pub/irs-dft/i1040gi--dft.pdf (tax-table.test.ts).",
          "ltcg": "2026-12-14 read in Rev. Proc. 2025-32 section 4.03 (https://www.irs.gov/pub/irs-drop/rp-25-32.pdf): maximum zero rate and 15 percent rate amounts for each status.",
          "standard_deduction": "2026-12-14 Rev. Proc. 2025-32 section 4.14(1) (https://www.irs.gov/pub/irs-drop/rp-25-32.pdf): 32,200 joint and surviving spouse, 24,150 head of household, 16,100 unmarried and married filing separately.; the same amounts are printed in the draft Instructions for Form 1040 (2026), https://www.irs.gov/pub/irs-dft/i1040gi--dft.pdf.",
          "aged_blind": "2026-12-14 Rev. Proc. 2025-32 section 4.14(2) and (3) (https://www.irs.gov/pub/irs-drop/rp-25-32.pdf): dependent limit greater of 1,350 or 450 plus earned income; 1,650 per condition, 2,050 if unmarried and not a surviving spouse. The draft Instructions for Form 1040 (2026) (https://www.irs.gov/pub/irs-dft/i1040gi--dft.pdf) print the same worksheet and a chart of 18,150 / 20,200 single, 33,850 to 38,800 joint, 17,750 to 22,700 separate, 26,200 / 28,250 head of household (tax-std-deduction.test.ts); the 65 test is born before January 2, 1962.",
          "qbi": "2026-12-14 Rev. Proc. 2025-32 section 4.26 (https://www.irs.gov/pub/irs-drop/rp-25-32.pdf): thresholds 403,500 / 201,775 / 201,750 and range ends 553,500 / 276,775 / 276,750, so ranges of 150,000 joint and 75,000 otherwise, as P.L. 119-21 section 70105 provides for years after 2025. Minimum deduction of 400 not modeled.",
          "retirement": "2026-12-14 Rev. Proc. 2025-19 section 2.01 (https://www.irs.gov/pub/irs-drop/rp-25-19.pdf): HSA limit 4,400 self-only and 8,750 family for 2026. The 1,000 catch-up (IRC 223(b)(3)), 6% excise (IRC 4973) and 10% early-distribution tax (IRC 72(t)) are statutory and were read for 2025.",
          "self_employment": "2026-12-14 2026 Social Security wage base 184,500 per the SSA table at https://www.ssa.gov/oact/cola/cbb.html; the 92.35%, 12.4%, 2.9%, 400 minimum and one-half deduction are statutory and were read in the 2025 Schedule SE.",
        "credits": "2026-12-14 draft Instructions for Schedule 8812 (2026), https://www.irs.gov/pub/irs-dft/i1040s8--dft.pdf: 2,200 per qualifying child, 1,700 refundable, phase-out at 400,000 joint and 200,000 for every other status. The 500 for other dependents is IRC 24(h)(4). Dependent eligibility and the Social Security number rules are not modeled.",
        "sch1a": "2026-12-14 every amount, threshold, rate and rounding rule was read on Schedule 1-A (Form 1040) 2026, https://www.irs.gov/pub/irs-pdf/f1040s1a.pdf (posted 12/1/2026): 25,000 tips; 12,500 (25,000 joint) overtime; 10,000 loan interest; 6,000 seniors; thresholds 150,000 / 300,000, 100,000 / 200,000, 75,000 / 150,000; 100, 200 per 1,000 and 6%; the senior test is born before January 2, 1962.",
        "law_2026": "2026-12-14 draft Instructions for Schedule A (2026), https://www.irs.gov/pub/irs-dft/i1040sca--dft.pdf: 0.5% of AGI floor on charity; mortgage insurance premiums line 8d with the worksheet that rounds the excess up to each 1,000 (500 separate) and divides by 10,000 (5,000 separate); Itemized Deduction Worksheet, Line 18 (5.4%, thresholds 768,700 joint and surviving spouse, 640,600 single and head of household, 384,350 separate). Draft Instructions for Form 1040 (2026), https://www.irs.gov/pub/irs-dft/i1040gi--dft.pdf: line 12f, 1,000 (2,000 joint), only if you do not itemize. Draft Instructions for Form 8995 (2026), https://www.irs.gov/pub/irs-dft/i8995--dft.pdf: line 16 minimum deduction of 400 for active qualified business income of at least 1,000, line 17 the greater of lines 15 and 16. Statute: IRC 170(b)(1)(I), 170(p), 163(h)(3)(E), 68, 199A(i)."
      },
      "aged_blind": {
          "_sources": "IRC 63(f), 63(c)(5): Rev. Proc. 2025-32 section 4.14(2) and (3).",
          "married_amount": 1650,
          "unmarried_amount": 2050,
          "dependent_minimum": 1350,
          "dependent_earned_add": 450
      },
      "sch1a": {
          "_sources": "IRC 224 (tips), 225 (overtime), 163(h)(4) (passenger vehicle loan interest), 151(d)(5)(C) (seniors), as added by P.L. 119-21; the amounts and limits are the ones printed on Schedule 1-A (Form 1040), tax years 2025 to 2028.",
          "tips_max": 25000,
          "overtime_max": 12500,
          "overtime_max_joint": 25000,
          "tips_overtime_threshold": 150000,
          "tips_overtime_threshold_joint": 300000,
          "tips_overtime_per_thousand": 100,
          "vehicle_max": 10000,
          "vehicle_threshold": 100000,
          "vehicle_threshold_joint": 200000,
          "vehicle_per_thousand": 200,
          "senior_amount": 6000,
          "senior_threshold": 75000,
          "senior_threshold_joint": 150000,
          "senior_rate": 0.06
      },
      "provisional": "The IRS has so far released only early drafts of the 2026 Form 1040 instructions (posted 11/24/2026), Schedule A and its instructions (12/2026) and Schedule 8812 instructions, plus Schedule 1-A and Form 1040 in near-final form; the IRS warns draft instructions may change. These figures agree with those drafts, Rev. Proc. 2025-32, the Internal Revenue Code and the SSA, but must be checked again against the final 2026 instructions.",
      "not_modeled": [
        "2026 rules from P.L. 119-21 and later laws that this calculation does not apply: the 90% limit on gambling losses; casualty losses (federally or state declared disasters, and the qualified net disaster loss added by P.L. 119-108, which also applies to 2025); the itemized deduction for educator expenses; and the changes to the alternative minimum tax exemption, the dependent care credit and the excess business loss limit"
      ]
  },
};
