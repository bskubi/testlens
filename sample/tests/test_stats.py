import pytest

from calc.stats import Binner, mean, normalize, running_totals


@pytest.mark.parametrize("values, expected", [([1, 2, 3], [0.0, 0.5, 1.0]), ([5, 5], [0.0, 0.0]), ([], [])])
def test_minmax(values, expected):
    assert normalize(values) == expected


@pytest.mark.example
def test_zscore():
    out = normalize([1.0, 2.0, 3.0], method="zscore")
    assert out[1] == 0.0 and out[0] == -out[2]


def test_zscore_constant():
    # a real bug: zscore of constant values divides by a zero sd
    assert normalize([4, 4, 4], method="zscore") == [0.0, 0.0, 0.0]


@pytest.mark.example
def test_unknown_method():
    with pytest.raises(ValueError):
        normalize([1, 2], method="rank")


def test_mean():
    assert mean([2, 4]) == 3.0


def test_binner():
    records = [{"x": 1.5, "id": "a"}, {"x": 7.2, "id": "b"}, {"x": 3.9, "id": "c"}]
    bins = Binner(width=3).bin(records, "x")
    assert sorted(bins) == [0, 1, 2]


def test_running_totals():
    assert list(running_totals([1, 2, 3])) == [1, 3, 6]


def test_summarize():
    import json

    from calc.stats import summarize
    out = json.loads(summarize([1, 2, 2, 3, 7, 8]))
    assert out["n"] == 6 and out["median"] == 2.5
