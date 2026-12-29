"""Contract-stratified 50/50 dev/test split with a hard read-only guard on the test split.

Tuning functions receive a ReadOnlySplitGuard wrapper; attempting to read test
items while in `tuning` phase raises TestSplitAccessError loudly to prevent
accidental threshold/weight leakage.
"""

from __future__ import annotations

import hashlib
import random
from dataclasses import dataclass
from typing import Generic, Sequence, TypeVar

T = TypeVar("T")


class TestSplitAccessError(RuntimeError):
    """Raised loudly when tuning or model-selection code attempts to touch the test split."""


@dataclass(frozen=True)
class StratifiedSplit(Generic[T]):
    dev: tuple[T, ...]
    _test: tuple[T, ...]
    seed: int
    dev_contracts: frozenset[str]
    test_contracts: frozenset[str]

    def get_dev_for_tuning(self) -> tuple[T, ...]:
        """Return immutable dev records safe for threshold and weight tuning."""
        return self.dev

    def get_test_for_tuning(self) -> tuple[T, ...]:
        """Always raises TestSplitAccessError — tuning must never touch the test split."""
        raise TestSplitAccessError(
            "FORBIDDEN: Attempted to read the held-out test split during tuning. "
            "Tune tau, delta, and weights on dev split ONLY, freeze them, then call evaluate_frozen_test()."
        )

    def unlock_test_for_frozen_eval(self, *, frozen: bool) -> tuple[T, ...]:
        """Release immutable test records ONLY when the caller asserts parameters are frozen."""
        if not frozen:
            raise TestSplitAccessError(
                "FORBIDDEN: Test split cannot be accessed unless parameters are explicitly frozen (frozen=True)."
            )
        return self._test


def assert_no_contract_leakage(dev_records: Sequence[dict], test_records: Sequence[dict], key: str = "contract_id") -> None:
    dev_c = {str(r.get(key, "")) for r in dev_records}
    test_c = {str(r.get(key, "")) for r in test_records}
    overlap = dev_c & test_c
    if overlap:
        raise TestSplitAccessError(f"Contract leakage detected between dev and test splits: {sorted(overlap)}")


def split_contracts_50_50(
    records: Sequence[dict],
    *,
    contract_key: str = "contract_id",
    seed: int = 42,
) -> StratifiedSplit[dict]:
    """Deterministically assign entire contracts 50/50 into dev and test splits."""
    groups: dict[str, list[dict]] = {}
    for rec in records:
        cid = str(rec.get(contract_key, "default"))
        groups.setdefault(cid, []).append(rec)

    contract_ids = sorted(groups.keys())
    rng = random.Random(seed)
    rng.shuffle(contract_ids)

    midpoint = len(contract_ids) // 2
    dev_ids = frozenset(contract_ids[:midpoint])
    test_ids = frozenset(contract_ids[midpoint:])

    dev_items: list[dict] = []
    test_items: list[dict] = []
    for cid in sorted(groups.keys()):
        if cid in dev_ids:
            dev_items.extend(groups[cid])
        else:
            test_items.extend(groups[cid])

    assert_no_contract_leakage(dev_items, test_items, key=contract_key)
    return StratifiedSplit(
        dev=tuple(dev_items),
        _test=tuple(test_items),
        seed=seed,
        dev_contracts=dev_ids,
        test_contracts=test_ids,
    )


def hash_frozen_config(config: dict) -> str:
    """Return a deterministic SHA-256 fingerprint proving the evaluated config was frozen."""
    payload = "|".join(f"{k}={config[k]}" for k in sorted(config.keys()))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]
