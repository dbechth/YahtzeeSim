namespace YahtzeeSim.Web.Components;

public sealed record PhysicalRollCandidate(
    string State,
    int[] Values,
    bool[] Held,
    double[] Confidence,
    string Message);
