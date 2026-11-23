# Usage: powershell -File uia-tree.ps1 -ProcessId <browser pid> [-Depth 3]
# (run it twice: the first query switches Chromium's accessibility on).
param([int]$ProcessId, [int]$Depth = 3)
# Lists the UI Automation tree of every top-level window of a process:
# what a screen reader can reach (control type, name, class).
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [System.Windows.Automation.AutomationElement]
$root = $A::RootElement
$cond = New-Object System.Windows.Automation.PropertyCondition($A::ProcessIdProperty, $ProcessId)
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
function Show($e, $d) {
    $c = $e.Current
    $vis = if ($c.IsOffscreen) { 'offscreen' } else { 'shown' }
    Write-Output ("{0}{1} '{2}' [{3}] {4}" -f ('  ' * $d), $c.ControlType.ProgrammaticName.Replace('ControlType.', ''), $c.Name, $c.ClassName, $vis)
    if ($d -ge $Depth) { return }
    $ch = $walker.GetFirstChild($e)
    $n = 0
    while ($ch -and $n -lt 12) { Show $ch ($d + 1); $ch = $walker.GetNextSibling($ch); $n++ }
}
foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)) { Show $w 0 }
# Also: can a page's document text be found by name anywhere?
$doc = New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
foreach ($w in $root.FindAll([System.Windows.Automation.TreeScope]::Children, $cond)) {
    foreach ($d in $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $doc)) { Write-Output ("DOCUMENT '{0}' in '{1}'" -f $d.Current.Name, $w.Current.Name) }
}
