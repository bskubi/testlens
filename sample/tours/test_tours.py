"""Tours of calc.stats (outside the testpaths, so the ordinary runs leave them out: they need the testlens_tour
plugin, which TestLens loads in its own runs)."""
import pytest

from calc.stats import Binner, normalize, running_totals
from testlens_tour import chart


@pytest.mark.example
def test_zscore_tour(tour):
    tour.intro("normalize puts values on a common scale. With method='zscore', each value becomes its distance from "
               "the mean, in units of the spread.")
    tour.when("calc.stats.normalize", starts=True, show=["values", "method"],
              say="normalize is called with {values} and method {method!r}.")
    tour.when("calc.stats.normalize", sets="m", show=["m"], say="The mean is {m}.")
    tour.when("calc.stats.normalize", sets="sd", show=["sd"],
              say="The spread (standard deviation) is {sd:.3f}. The next line divides each distance by it.")
    tour.when("calc.stats.normalize", returns=True, show=["returned"],
              say="It returns {returned}: the middle value is the mean, so it becomes 0.")
    out = normalize([1.0, 2.0, 3.0], method="zscore")
    assert out[1] == 0.0


@pytest.mark.example
def test_unknown_method_tour(tour):
    tour.when("calc.stats.normalize", raises=ValueError, say="No branch takes method 'rank', so it raises {raised!r}.")
    with pytest.raises(ValueError):
        normalize([1, 2], method="rank")


@pytest.mark.example
def test_running_totals_tour(tour):
    tour.when("calc.stats.running_totals", sets="total", nth=3, show=["total", "v"],
              say="After adding {v}, the running total is {total}.")
    assert list(running_totals([1, 2, 3])) == [1, 3, 6]


@pytest.mark.example
def test_mean_inside_normalize_tour(tour):
    # a step inside a function (mean) called from the line that sets the next step's variable (m = mean(values)):
    # the next step's line started before its step was watched, and its stop waits for the first one's
    tour.when("calc.stats.mean", starts=True, show=["values"], say="normalize asks mean for the mean of {values}.")
    tour.when("calc.stats.normalize", sets="m", show=["m"], say="Back in normalize, m is {m}.")
    tour.when("calc.stats.normalize", sets="sd", say="And the spread is {sd:.3f}.")
    normalize([1.0, 2.0, 3.0], method="zscore")


def draw_spread(v):
    """The values on a line, the mean, and one spread either side (matplotlib, for plot=)."""
    import matplotlib.pyplot as plt
    fig, ax = plt.subplots(figsize=(4.5, 1.4))
    ax.axvspan(v.m - v.sd, v.m + v.sd, alpha=0.2, label="mean ± sd")
    ax.scatter(v.values, [0] * len(v.values), zorder=3)
    ax.axvline(v.m, color="k", lw=1)
    ax.set_yticks([])
    ax.legend(loc="upper left", fontsize=8)
    return fig


@pytest.mark.example
def test_zscore_in_pictures_tour(tour):
    tour.diagram("zscore", """
        flowchart LR
          values[the values] --> mean[their mean m] --> spread[their spread sd] --> scaled[each value: its distance from m, in sds]
    """)
    tour.when("calc.stats.normalize", sets="m", at="zscore:mean", chart=chart.bars(y="values", rule="m"),
              say="The mean is {m}: the dashed line.")
    tour.when("calc.stats.normalize", sets="sd", at="zscore:spread", plot=draw_spread,
              say="The spread is {sd:.2f}: the band around the mean.")
    tour.when("calc.stats.normalize", returns=True, at="zscore:scaled", chart=chart.points(x="values", y="returned"),
              say="Each value becomes its distance from the mean, in spreads: {returned}.")
    out = normalize([1.0, 2.0, 3.0, 6.0], method="zscore")
    assert out[2] == 0.0


@pytest.mark.example
def test_binning_recorded_tour(tour):
    tour.record("calc.stats.Binner.bin", "out", chart=chart.bars(y="[len(v) for v in out.values()]", x="list(out)"),
                say="Record by record, the bins fill up: {returned}.")
    records = [{"x": x} for x in (1.5, 7.2, 3.9, 0.4, 8.8, 4.1)]
    bins = Binner(width=3).bin(records, "x")
    assert sorted(bins) == [0, 1, 2]
