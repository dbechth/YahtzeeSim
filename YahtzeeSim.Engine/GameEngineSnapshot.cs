namespace YahtzeeSim.Engine;

public sealed class GameEngineSnapshot
{
    public int RollCount { get; set; }
    public GameMode Mode { get; set; }
    public DiceInputMode DiceInputMode { get; set; }
    /// <summary>False when absent from legacy saves, so existing Full Sheet games keep their original scoring rules.</summary>
    public bool FullSheetYahtzeeBonusEnabled { get; set; }
    public List<DieState> Dice { get; set; } = [];
    public List<GameCardState> Cards { get; set; } = [];
}
