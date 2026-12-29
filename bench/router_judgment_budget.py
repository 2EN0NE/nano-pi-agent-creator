"""Pair admission ledger, in millionths of a USD. Not a provider spending limit.

Reserve only limits enforceable by the transport, not predictions from prior cells.
A reservation survives process death; it is released only by verified settlement.
"""

import sqlite3
from contextlib import contextmanager
from pathlib import Path

ARMS = ("control", "v1", "v2", "v3")
STAGES = ("tier", "pool", "execution")
TOTAL_CAP = 30_000_000
ARM_CAP = 10_000_000


class BudgetDenied(RuntimeError):
    pass


def _amount(value):
    return type(value) is int and 0 <= value <= TOTAL_CAP


class JudgmentBudget:
    def __init__(self, path, *, read_only=False):
        self.path = path
        self.read_only = read_only
        if read_only:
            return
        with self._transaction() as db:
            db.execute("""CREATE TABLE IF NOT EXISTS reservations (
                pair TEXT NOT NULL, arm TEXT NOT NULL, stage TEXT NOT NULL,
                ceiling INTEGER NOT NULL, charge INTEGER,
                PRIMARY KEY(pair, arm, stage))""")
            db.execute("CREATE TABLE IF NOT EXISTS stop (reason TEXT NOT NULL)")
            db.execute("""CREATE TABLE IF NOT EXISTS sends (
                pair TEXT NOT NULL, arm TEXT NOT NULL, stage TEXT NOT NULL,
                request_id TEXT NOT NULL, bound INTEGER NOT NULL,
                PRIMARY KEY(pair, arm, stage, request_id))""")

    @contextmanager
    def _transaction(self):
        location = Path(self.path).resolve().as_uri() + "?mode=ro" if self.read_only else self.path
        db = sqlite3.connect(location, uri=self.read_only, isolation_level=None, timeout=5)
        try:
            db.execute("BEGIN" if self.read_only else "BEGIN IMMEDIATE")
            yield db
            db.commit()
        except BaseException:
            db.rollback()
            raise
        finally:
            db.close()

    @staticmethod
    def _snapshot(db):
        result = {arm: {"spent": 0, "reserved": 0} for arm in ARMS}
        for arm, ceiling, charge in db.execute("SELECT arm, ceiling, charge FROM reservations"):
            if charge is None:
                result[arm]["reserved"] += ceiling
            else:
                result[arm]["spent"] += charge
        return result

    def snapshot(self):
        with self._transaction() as db:
            return self._snapshot(db)

    def increase_ceiling(self, pair, arm, stage, ceiling):
        """Top up an active reservation within the unchanged arm and total caps."""
        if arm not in ARMS or stage not in STAGES or not _amount(ceiling) or ceiling <= 0:
            raise BudgetDenied("invalid ceiling top-up")
        with self._transaction() as db:
            if db.execute("SELECT 1 FROM stop").fetchone():
                raise BudgetDenied("settlement is uncertain; cannot top up")
            row = db.execute("SELECT ceiling, charge FROM reservations WHERE pair = ? AND arm = ? AND stage = ?",
                             (pair, arm, stage)).fetchone()
            if row is None or row[1] is not None or ceiling <= row[0]:
                raise BudgetDenied("no active reservation to top up")
            totals = self._snapshot(db)
            delta = ceiling - row[0]
            if arm != "control" and totals[arm]["spent"] + totals[arm]["reserved"] + delta > ARM_CAP:
                raise BudgetDenied("experimental arm cap would be exceeded")
            if sum(totals[a]["spent"] + totals[a]["reserved"] for a in ARMS) + delta > TOTAL_CAP:
                raise BudgetDenied("total cap would be exceeded")
            db.execute("UPDATE reservations SET ceiling = ? WHERE pair = ? AND arm = ? AND stage = ?",
                       (ceiling, pair, arm, stage))

    def release_unstarted(self, pair):
        """Release only zero-send, unsettled reservations after a stopped group; never refund charges."""
        with self._transaction() as db:
            if db.execute("SELECT 1 FROM stop").fetchone():
                raise BudgetDenied("settlement is uncertain; cannot release reservations")
            rows = db.execute("""SELECT r.arm, r.stage, r.charge, COUNT(s.request_id)
                FROM reservations r LEFT JOIN sends s
                  ON s.pair = r.pair AND s.arm = r.arm AND s.stage = r.stage
                WHERE r.pair = ? GROUP BY r.arm, r.stage, r.charge""", (pair,)).fetchall()
            if not rows:
                raise BudgetDenied("unknown group")
            if any(charge is None and count > 0 for _, _, charge, count in rows):
                raise BudgetDenied("started reservations must be settled or retained")
            deleted = db.execute("""DELETE FROM reservations WHERE pair = ? AND charge IS NULL
                AND NOT EXISTS (SELECT 1 FROM sends WHERE sends.pair = reservations.pair
                    AND sends.arm = reservations.arm AND sends.stage = reservations.stage)""", (pair,)).rowcount
        return deleted

    def statement(self, pair):
        """Read the per-stage ledger in micro-USD; null charges are unsettled."""
        with self._transaction() as db:
            rows = db.execute("""SELECT r.arm, r.stage, r.ceiling, COUNT(s.request_id),
                    COALESCE(SUM(s.bound), 0), r.charge
                FROM reservations r LEFT JOIN sends s
                  ON s.pair = r.pair AND s.arm = r.arm AND s.stage = r.stage
                WHERE r.pair = ? GROUP BY r.arm, r.stage, r.ceiling, r.charge""", (pair,)).fetchall()
        if not rows:
            raise BudgetDenied("unknown group")
        result = {arm: {} for arm in ARMS}
        for arm, stage, ceiling, count, authorized, charge in rows:
            result[arm][stage] = {"ceiling": ceiling, "sendCount": count, "authorized": authorized, "charge": charge}
        return result

    def reserve(self, pair, ceilings):
        if not isinstance(pair, str) or not pair or not isinstance(ceilings, dict) or set(ceilings) != set(ARMS):
            raise BudgetDenied("complete four-arm group required")
        for arm in ARMS:
            prices = ceilings[arm]
            if not isinstance(prices, dict) or set(prices) != set(STAGES) or not all(_amount(v) for v in prices.values()):
                raise BudgetDenied(f"unknown or invalid maximum for {arm}")
            if arm == "control" and prices["pool"] != 0:
                raise BudgetDenied("control cannot reserve a pool request")
        with self._transaction() as db:
            if db.execute("SELECT 1 FROM stop").fetchone():
                raise BudgetDenied("settlement is uncertain; no new group allowed")
            if db.execute("SELECT 1 FROM reservations WHERE pair = ?", (pair,)).fetchone():
                raise BudgetDenied("group was already reserved")
            totals = self._snapshot(db)
            projected = {arm: sum(totals[arm].values()) + sum(ceilings[arm].values()) for arm in ARMS}
            if any(projected[arm] > ARM_CAP for arm in ARMS[1:]):
                raise BudgetDenied("experimental arm cap would be exceeded")
            if sum(projected.values()) > TOTAL_CAP:
                raise BudgetDenied("total cap would be exceeded")
            db.executemany("INSERT INTO reservations VALUES (?, ?, ?, ?, NULL)", (
                (pair, arm, stage, ceilings[arm][stage]) for arm in ARMS for stage in STAGES
            ))

    def authorize_send(self, pair, arm, stage, request_id, bound):
        """Consume a bound before a transport sends; never refund on timeout or retry."""
        if not isinstance(request_id, str) or not request_id or not _amount(bound) or bound == 0:
            raise BudgetDenied("missing request identity or positive transport bound")
        with self._transaction() as db:
            if db.execute("SELECT 1 FROM stop").fetchone():
                raise BudgetDenied("settlement is uncertain; sending is disabled")
            row = db.execute("SELECT ceiling, charge FROM reservations WHERE pair = ? AND arm = ? AND stage = ?", (pair, arm, stage)).fetchone()
            if row is None or row[1] is not None:
                raise BudgetDenied("no active reservation for request")
            allocated = db.execute("SELECT COALESCE(SUM(bound), 0) FROM sends WHERE pair = ? AND arm = ? AND stage = ?", (pair, arm, stage)).fetchone()[0]
            if allocated + bound > row[0]:
                raise BudgetDenied("stage would exceed its reserved ceiling")
            try:
                db.execute("INSERT INTO sends VALUES (?, ?, ?, ?, ?)", (pair, arm, stage, request_id, bound))
            except sqlite3.IntegrityError as error:
                raise BudgetDenied("request identity already used") from error

    def settle(self, pair, arm, charges):
        failure = None
        with self._transaction() as db:
            rows = db.execute("""SELECT r.stage, r.ceiling, r.charge, COALESCE(SUM(s.bound), 0)
                FROM reservations r LEFT JOIN sends s
                  ON s.pair = r.pair AND s.arm = r.arm AND s.stage = r.stage
                WHERE r.pair = ? AND r.arm = ? GROUP BY r.stage, r.ceiling, r.charge""", (pair, arm)).fetchall()
            if len(rows) != len(STAGES) or any(charge is not None for _, _, charge, _ in rows):
                raise BudgetDenied("unknown or already settled cell")
            if not isinstance(charges, dict) or set(charges) != set(STAGES) or not all(_amount(cost) for cost in charges.values()):
                failure = "unknown charge: reservation retained"
            elif any(charges[stage] > min(ceiling, authorized) for stage, ceiling, _, authorized in rows):
                failure = "provider charge exceeds authorized requests; reservation retained"
            if failure:
                db.execute("INSERT INTO stop SELECT ? WHERE NOT EXISTS (SELECT 1 FROM stop)", (failure,))
            else:
                db.executemany("UPDATE reservations SET charge = ? WHERE pair = ? AND arm = ? AND stage = ?", (
                    (charges[stage], pair, arm, stage) for stage in STAGES
                ))
        if failure:
            raise BudgetDenied(failure)
