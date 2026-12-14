#!/usr/bin/env python3
"""Records what taxapp's Python tax engine answers for a fixed set of scenarios, so the TypeScript port can be checked against it.

    python3 scripts/tax-parity-generate.py /path/to/taxapp  > packages/engine/test/fixtures/tax-parity.json

The scenarios are the ones in taxapp's own tests plus a seeded random sweep. Run it again only when the Python engine's behaviour is meant
to change (or to extend the scenarios), and review the fixture diff. The TypeScript test (tax-parity.test.ts) fails on any difference in
an amount, a warning or an explanation text.
"""
import hashlib, json, random, sys
from decimal import Decimal

root = sys.argv[1] if len(sys.argv) > 1 else "../taxapp"
sys.path.insert(0, root)
from taxapp import engine, params, form1040  # noqa: E402
from taxapp import books as _books  # noqa: E402

S = {"taxpayer.filing_status": "single"}
M = {"taxpayer.filing_status": "mfj"}

def lot(term, basis, proceeds, covered=True, wash=0):
    return {"term": term, "basis": basis, "proceeds": proceeds, "covered": covered, "wash": wash}

HAND = [
    ("single wages tax table", {**S, "w2.0.box1": 100000, "w2.0.box2": 15000}),
    ("above 100k formula", {**S, "w2.0.box1": 150000}),
    ("qdcg zero bucket", {**M, "w2.0.box1": 80000, "div.0.box1a": 10000, "div.0.box1b": 10000}),
    ("unsupported flagged", {**S, "w2.0.box1": 50000, "g.0.box1": 9000}),
    ("ctc base", {**M, "w2.0.box1": 150000}),
    ("ctc 2 kids 1 other", {**M, "w2.0.box1": 150000, "dependents.children_under_17": 2, "dependents.other": 1}),
    ("ctc phaseout", {**M, "w2.0.box1": 410500, "dependents.children_under_17": 1}),
    ("loss capped", {**S, "w2.0.box1": 50000, "capgain.long": -10000}),
    ("high income mfj full stack", {**M, "w2.0.box1": 400000, "w2.0.box2": 80000, "w2.0.box5": 400000, "w2.0.box6": 7600, "w2.0.box17": 30000, "salt.real_estate": 15000, "1098.0.box1": 20000, "charity.cash": 10000, "int.0.box1": 5000}),
    ("salt phaseout", {**S, "w2.0.box1": 520000, "w2.0.box17": 50000}),
    ("salt floor", {**S, "w2.0.box1": 900000, "w2.0.box17": 50000}),
    ("high income warns", {**S, "w2.0.box1": 350000}),
    ("mortgage limit avg", {**M, "w2.0.box1": 300000, "1098.0.box1": 44888.51, "1098.0.box2": 867389.12, "mortgage.0.avg_balance": 800000}),
    ("mortgage two point", {**M, "w2.0.box1": 300000, "1098.0.box1": 44888.51, "1098.0.box2": 867389.12, "mortgage.0.end_balance": 559663.35}),
    ("mortgage mfs", {"taxpayer.filing_status": "mfs", "w2.0.box1": 200000, "1098.0.box1": 10000, "mortgage.0.avg_balance": 500000}),
    ("mortgage no balance data", {**M, "w2.0.box1": 200000, "1098.0.box1": 10000}),
    ("ira code 2", {**M, "w2.0.box1": 100000, "r.0.box1": 7000, "r.0.box2a": 7000, "r.0.box4": 0, "r.0.code": "2", "r.0.ira": True}),
    ("ira code 1 penalty", {**M, "w2.0.box1": 100000, "r.0.box1": 7000, "r.0.box2a": 7000, "r.0.code": "1"}),
    ("ira code 1 exception", {**M, "w2.0.box1": 100000, "r.0.box1": 7000, "r.0.box2a": 7000, "r.0.code": "1", "r_override.0.exception": True}),
    ("ira override taxable", {**M, "w2.0.box1": 100000, "r.0.box1": 7000, "r.0.box2a": 7000, "r.0.box4": 500, "r.0.code": "7", "r.0.taxable_not_determined": True, "r_override.0.taxable": 4000}),
    ("ira not determined", {**M, "w2.0.box1": 100000, "r.0.box1": 7000, "r.0.code": "7", "r.0.taxable_not_determined": True}),
    ("hsa within family", {**M, "w2.0.box1": 100000, "w2.0.box12.W": 8549.92, "hsa.coverage": "family"}),
    ("hsa excess self", {**M, "w2.0.box1": 100000, "w2.0.box12.W": 8549.92, "hsa.coverage": "self"}),
    ("hsa catchup direct", {**M, "w2.0.box1": 100000, "w2.0.box12.W": 8000, "hsa.coverage": "family", "hsa.direct_contributions": 1500, "hsa.catchup_persons": 1}),
    ("hsa unknown coverage", {**M, "w2.0.box1": 100000, "w2.0.box12.W": 8549.92}),
    ("carryover used up", {**S, "w2.0.box1": 100000, "capgain.long": 10000, "carryover.capital_loss_long": 4000, "carryover.capital_loss_short": 1000}),
    ("loss carried short first", {**S, "w2.0.box1": 100000, "capgain.short": -5000, "capgain.long": -2000}),
    ("mixed loss short", {**S, "w2.0.box1": 100000, "capgain.short": -9000, "capgain.long": 2000}),
    ("mixed loss long", {**S, "w2.0.box1": 100000, "capgain.short": 2000, "capgain.long": -9000}),
    ("small gain no carry", {**S, "w2.0.box1": 100000, "capgain.long": 500}),
    ("schedule c and se", {**S, "nec.0.box1": 100000, "nec.0.box4": 1000, "bus.expenses.taxpayer": 20000}),
    ("se shares w2 wage base", {**S, "w2.0.box1": 170000, "w2.0.box3": 170000, "nec.0.box1": 50000, "bus.expenses.taxpayer": 0}),
    ("se below minimum", {**S, "nec.0.box1": 400, "bus.expenses.taxpayer": 0}),
    ("se loss", {**S, "w2.0.box1": 50000, "nec.0.box1": 1000, "bus.expenses.taxpayer": 3000}),
    ("se no expenses warns", {**S, "nec.0.box1": 5000}),
    ("se spouse separate", {**M, "nec.0.box1": 40000, "nec.1.box1": 40000, "nec.1.owner": "spouse", "bus.expenses.taxpayer": 0, "bus.expenses.spouse": 0}),
    ("addl medicare on se", {**S, "nec.0.box1": 300000, "bus.expenses.taxpayer": 0}),
    ("qbi above threshold no wages", {**S, "nec.0.box1": 400000, "bus.expenses.taxpayer": 0}),
    ("qbi above threshold wages", {**S, "nec.0.box1": 400000, "bus.expenses.taxpayer": 0, "qbi.w2wages.taxpayer": 100000}),
    ("qbi sstb phased out", {**S, "nec.0.box1": 400000, "bus.expenses.taxpayer": 0, "qbi.w2wages.taxpayer": 100000, "qbi.sstb.taxpayer": 1}),
    ("qbi phase in range", {**S, "nec.0.box1": 250000, "bus.expenses.taxpayer": 0, "qbi.w2wages.taxpayer": 20000}),
    ("qbi sstb phase in", {**S, "nec.0.box1": 230000, "bus.expenses.taxpayer": 0, "qbi.w2wages.taxpayer": 20000, "qbi.sstb.taxpayer": 1}),
    ("qbi ubia", {**S, "nec.0.box1": 300000, "bus.expenses.taxpayer": 0, "qbi.w2wages.taxpayer": 10000, "qbi.ubia.taxpayer": 400000}),
    ("qbi loss", {**S, "w2.0.box1": 90000, "nec.0.box1": 1000, "bus.expenses.taxpayer": 5000}),
    ("qbi two owners one loss", {**M, "nec.0.box1": 120000, "nec.1.box1": 10000, "nec.1.owner": "spouse", "bus.expenses.taxpayer": 10000, "bus.expenses.spouse": 30000}),
    ("qbi capped by net capital gain", {**S, "nec.0.box1": 30000, "bus.expenses.taxpayer": 0, "div.0.box1a": 40000, "div.0.box1b": 40000}),
    ("lots mixed", {**S, "w2.0.box1": 100000, "lot.0.0": lot("long", 1000, 5000), "lot.0.1": lot("short", 2000, 1500, covered=False), "lot.0.2": lot("undetermined", None, 900), "lot.0.3": lot("long", None, 400)}),
    ("lot override and wash", {**S, "w2.0.box1": 100000, "lot.0.0": lot("short", 1000, 800, wash=150), "lot.0.1": lot("long", 0, 3000, covered=False), "lot_override.0.1.basis": 1200, "lot_override.0.0.term": "long"}),
    ("broker nets and lots by account", {**S, "w2.0.box1": 100000, "b.0.short_net": 1200, "b.0.long_net": 3400, "b.1.long_net": -500, "lot.1.0": lot("long", 100, 700)}),
    ("qdcg 15 bucket", {**S, "w2.0.box1": 90000, "div.0.box1a": 20000, "div.0.box1b": 15000, "capgain.long": 30000, "div.0.box2a": 1000}),
    ("qdcg 20 bucket", {**S, "w2.0.box1": 600000, "capgain.long": 400000, "div.0.box1a": 10000, "div.0.box1b": 10000}),
    ("niit", {**S, "w2.0.box1": 250000, "int.0.box1": 30000, "div.0.box1a": 20000, "capgain.long": 50000}),
    ("addl medicare wages", {**M, "w2.0.box1": 300000, "w2.0.box5": 300000, "w2.0.box6": 5000, "w2.1.box5": 100000}),
    ("hoh status", {"taxpayer.filing_status": "hoh", "w2.0.box1": 70000, "dependents.children_under_17": 1}),
    ("medical over floor", {**S, "w2.0.box1": 60000, "medical.total": 12000, "salt.state_estimated": 3000, "charity.cash": 2000}),
    ("charity stock", {**S, "w2.0.box1": 200000, "charity.cash": 20000, "charity.stock_ltcg_fmv": 70000}),
    ("stock gift without value warns", {**S, "w2.0.box1": 80000, "donation.0.type": "stock"}),
    ("estimated payments", {**S, "w2.0.box1": 80000, "payments.estimated": 6000.5, "int.0.box4": 12.34}),
    ("fractions and cents", {**S, "w2.0.box1": 71234.56, "int.0.box1": 123.45, "w2.0.box2": 8123.99}),
    ("bad status", {"taxpayer.filing_status": "widow", "w2.0.box1": 1}),
    ("no status", {"w2.0.box1": 1}),
]

BUSINESS = [
    ("books only", {**S}, {"taxpayer": ("90000", "5000", "12000.50")}),
    ("books and 1099 higher", {**S, "nec.0.box1": 70000, "bus.receipts.taxpayer": 500}, {"taxpayer": ("60000", "0", "8000")}),
    ("books both owners", {**M, "w2.0.box1": 40000}, {"taxpayer": ("30000", "1000", "2500"), "spouse": ("50000.25", "0", "49000")}),
    ("books spouse loss", {**M}, {"taxpayer": ("80000", "0", "10000"), "spouse": ("5000", "0", "20000")}),
]

def encode(v):
    if isinstance(v, Decimal): return str(v)
    raise TypeError(type(v))

def run(name, facts, business=None, year=2025):
    # Amounts are recorded as text ("11605.0"), which is how the app holds them; JSON would otherwise lose a trailing ".0".
    facts = {k: (repr(v) if isinstance(v, float) else v) for k, v in facts.items()}
    f = dict(facts)
    old = _books.summarize
    if business is not None:
        f["books.0.kind"] = "x"   # makes the Python engine ask its books reader; the TypeScript port is handed the figures directly
        owners = {w: {"income": Decimal(i), "cogs": Decimal(c), "deductible": Decimal(d)} for w, (i, c, d) in business.items()}
        _books.summarize = lambda facts, year: {"owners": owners, "notes": ["books note"]}
    try:
        try:
            L, W = engine.calc(f, year)
            out = {"lines": [[k, str(v["value"]), v["how"]] for k, v in L.items()], "warnings": W}
            rows = form1040.rows(L, {k: v for k, v in f.items()})
            out["rows"] = [[r["line"], None if r["value"] is None else str(r["value"]), r["how"], r["status"]] for r in rows]
        except ValueError as ex:
            out = {"error": str(ex)}
    finally:
        _books.summarize = old
    case = {"name": name, "year": year, "facts": facts}
    if business is not None:
        case["business"] = {w: {"income": i, "cogs": c, "deductible": d} for w, (i, c, d) in business.items()}
    case.update(out)
    return case

def packed(case):
    """Large sweeps keep amounts in full and the texts as one hash, so the fixture stays small."""
    if "error" in case: return case
    texts = json.dumps([[l[0], l[2]] for l in case["lines"]] + case["warnings"] + [r[2] for r in case["rows"]], sort_keys=False)
    case = dict(case)
    case["values"] = [[l[0], l[1]] for l in case.pop("lines")]
    case["rowValues"] = [[r[0], r[1], r[3]] for r in case.pop("rows")]
    case["warningCount"] = len(case.pop("warnings"))
    case["texts"] = hashlib.sha256(texts.encode()).hexdigest()
    return case

def sweep(n, seed):
    rnd = random.Random(seed)
    def amt(lo, hi): return round(rnd.uniform(lo, hi), 2) if rnd.random() < .6 else rnd.randrange(int(lo), int(hi) + 1, 50)
    cases = []
    for i in range(n):
        st = rnd.choice(["single", "mfj", "mfs", "hoh"])
        f = {"taxpayer.filing_status": st}
        if rnd.random() < .85: f["w2.0.box1"] = amt(0, 450000)
        if "w2.0.box1" in f:
            f["w2.0.box2"] = amt(0, f["w2.0.box1"] * .3 + 1)
            if rnd.random() < .5: f["w2.0.box3"] = min(f["w2.0.box1"], 176100); f["w2.0.box5"] = f["w2.0.box1"]; f["w2.0.box6"] = round(f["w2.0.box1"] * .0145, 2)
            if rnd.random() < .4: f["w2.0.box17"] = amt(0, 40000)
        if rnd.random() < .4: f["int.0.box1"] = amt(0, 60000)
        if rnd.random() < .35: f["div.0.box1a"] = d = amt(0, 50000); f["div.0.box1b"] = round(d * rnd.random(), 2)
        if rnd.random() < .3: f["capgain.long"] = amt(-60000, 300000)
        if rnd.random() < .25: f["capgain.short"] = amt(-30000, 60000)
        if rnd.random() < .15: f["carryover.capital_loss_long"] = amt(0, 20000)
        if rnd.random() < .3: f["nec.0.box1"] = amt(0, 400000); f["bus.expenses.taxpayer"] = amt(0, 80000)
        if st in ("mfj", "mfs") and rnd.random() < .25: f["nec.1.box1"] = amt(0, 200000); f["nec.1.owner"] = "spouse"; f["bus.expenses.spouse"] = amt(0, 50000)
        if "nec.0.box1" in f and rnd.random() < .5: f["qbi.w2wages.taxpayer"] = amt(0, 150000)
        if "nec.0.box1" in f and rnd.random() < .3: f["qbi.sstb.taxpayer"] = 1
        if rnd.random() < .25: f["1098.0.box1"] = amt(1000, 60000); f["mortgage.0.avg_balance"] = amt(200000, 1200000)
        if rnd.random() < .25: f["salt.real_estate"] = amt(0, 30000)
        if rnd.random() < .25: f["charity.cash"] = amt(0, 50000)
        if rnd.random() < .2: f["medical.total"] = amt(0, 40000)
        if rnd.random() < .2: f["dependents.children_under_17"] = rnd.randrange(0, 4); f["dependents.other"] = rnd.randrange(0, 2)
        if rnd.random() < .12: f["r.0.box1"] = amt(1000, 80000); f["r.0.box2a"] = f["r.0.box1"]; f["r.0.code"] = rnd.choice(["1", "7", "2", "G"])
        if rnd.random() < .12: f["w2.0.box12.W"] = amt(500, 12000); f["hsa.coverage"] = rnd.choice(["self", "family"])
        if rnd.random() < .2: f["payments.estimated"] = amt(0, 30000)
        cases.append(packed(run(f"sweep {i}", f)))
    return cases

cases = [run(n, f) for n, f in HAND] + [run(n, f, b) for n, f, b in BUSINESS]
out = {"generatedFrom": "taxapp engine.py and form1040.py", "paramsYear": 2025, "cases": cases, "sweep": sweep(300, 20251214)}
json.dump(out, sys.stdout, separators=(",", ":"), default=encode)
