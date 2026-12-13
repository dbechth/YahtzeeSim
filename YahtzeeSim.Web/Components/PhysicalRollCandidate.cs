namespace YahtzeeSim.Web.Components;

public sealed record PhysicalRollCandidate(
    string State,
    int[] Values,
    bool[] Held,
    double[] Confidence,
    string Message);

public sealed record CameraDevice(string Id, string Label);

public sealed record CameraConfiguration
{
    public string Message { get; init; } = "";
    public CameraDevice[] Devices { get; init; } = [];
    public string SelectedDeviceId { get; init; } = "";
    public double Zoom { get; init; } = 1;
    public double MinZoom { get; init; } = 1;
    public double MaxZoom { get; init; } = 3;
    public double ZoomStep { get; init; } = 0.1;
    public bool HardwareZoom { get; init; }
    public int Width { get; init; }
    public int Height { get; init; }
    public string FacingMode { get; init; } = "camera";
}
