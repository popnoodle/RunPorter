# Foreground, one local window, no installed service. Closing this console stops sharing.
[CmdletBinding()]
param(
 [Parameter(Mandatory)][string]$DeviceSid,
 [Parameter(Mandatory)][Guid]$DeviceId,
 [Parameter(Mandatory)][string]$Workspace,
 [Parameter(Mandatory)][string]$Subject,
 [Parameter(Mandatory)][ValidateScript({$_ -gt 0 -and $_ -le 9007199254740991})][long]$Revision,
 [Parameter(Mandatory)][string]$Project,
 [Parameter(Mandatory)][ValidatePattern('^runporter-view-[a-z0-9-]{1,52}$')][string]$Pipe,
 [string]$Label = 'Test',
 [int]$WindowProcessId,
 [switch]$TestWindow,
 [switch]$AllowScreen,
 [ValidateRange(1,120)][int]$Minutes=15
)
$ErrorActionPreference='Stop'

# This predicate runs before any call to the capture API, including for
# window discovery. The expected fields come from the local operator.
function Test-ShareBinding($query) {
  return (
    [string]::Equals($query.workspace,$Workspace,[StringComparison]::Ordinal) -and
    [string]::Equals($query.subject,$Subject,[StringComparison]::Ordinal) -and
    [string]::Equals($query.deviceId,$DeviceId.ToString(),[StringComparison]::Ordinal) -and
    [string]::Equals($query.project,$Project,[StringComparison]::Ordinal) -and
    ($query.revision -is [int] -or $query.revision -is [long]) -and
    $query.revision -eq $Revision -and
    ($query.generation -is [int] -or $query.generation -is [long]) -and
    $query.generation -gt 0 -and $query.generation -le 9007199254740991 -and
    $query.requestId -is [string] -and
    $query.requestId -cmatch '\A[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}\z' -and
    (($query.type -ceq 'screenshot' -and $AllowScreen -and $null -eq $query.window) -or
     (($query.type -ceq 'windows' -or $query.type -ceq 'window_capture') -and
      [string]::Equals($query.window,$Label,[StringComparison]::Ordinal)))
  )
}
if ($DeviceSid -notmatch '^S-1-5-21-(\d+-){3}\d+$' -or $Label -notmatch '^[\p{L}\p{N} _.-]{1,48}$') { throw 'Invalid parameters' }
if ($TestWindow -and $WindowProcessId) { throw 'Choose one window' }
if (!$TestWindow -and !$WindowProcessId -and !$AllowScreen) { throw 'Nothing selected' }
if (-not [Environment]::UserInteractive -or (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Run unelevated on the interactive desktop' }
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Windows.Forms;
using System.Diagnostics;
using System.Threading.Tasks;
public static class ApprovedFrame {
  [StructLayout(LayoutKind.Sequential)] struct Rect {public int x,y,r,b;}
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr w, out Rect rc);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out int pid);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr w, IntPtr dc, uint flags);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr w);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  public static bool Visible(IntPtr w,int expected){
    int pid;
    return w!=IntPtr.Zero && GetWindowThreadProcessId(w,out pid)!=0 && pid==expected && !IsIconic(w) && IsWindowVisible(w);
  }
  static byte[] Capture(bool screen, IntPtr w, int pid) {
    Rectangle bounds;
    if(screen) bounds=Screen.PrimaryScreen.Bounds;
    else {
      Rect rc;
      if(!Visible(w,pid) || !GetWindowRect(w,out rc)) return null;
      bounds=new Rectangle(rc.x,rc.y,rc.r-rc.x,rc.b-rc.y);
    }
    if(bounds.Width<1 || bounds.Height<1 || (long)bounds.Width*bounds.Height>16777216) return null;
    using(var source=new Bitmap(bounds.Width,bounds.Height)) {
      using(var g=Graphics.FromImage(source)){
        if(screen) g.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
        else {
          var dc=g.GetHdc();
          try { if(!PrintWindow(w,dc,2) || !Visible(w,pid)) return null; }
          finally {g.ReleaseHdc(dc);}
        }
      }
      for(int limit=1280;limit>=320;limit=limit*3/4) {
        double ratio=Math.Min(1.0,(double)limit/Math.Max(source.Width,source.Height));
        using(var scaled=new Bitmap(source,Math.Max(1,(int)(ratio*source.Width)),Math.Max(1,(int)(ratio*source.Height))))
        using(var stream=new MemoryStream()){
          scaled.Save(stream,ImageFormat.Jpeg);
          if(stream.Length>44000) continue;
          return stream.ToArray();
        }
      }
    }
    return null;
  }
  public static string Preview(bool screen, IntPtr w, int pid, string context, Process peer, DateTime until) {
    // PrintWindow may block. Let the foreground thread keep pumping messages
    // and stop the presenter on a hung renderer instead of accumulating jobs.
    var elapsed=Stopwatch.StartNew();
    var work=Task.Run(()=>Capture(screen,w,pid));
    while(!work.IsCompleted){
      if(elapsed.ElapsedMilliseconds>=6000 || DateTime.UtcNow>=until)
        throw new TimeoutException("Capture stopped");
      Application.DoEvents();
      System.Threading.Thread.Sleep(30);
    }
    var bytes=work.GetAwaiter().GetResult();
    if(bytes==null || peer.HasExited || DateTime.UtcNow>=until) return null;
    using(var stream=new MemoryStream(bytes,false))
          using(var image=Image.FromStream(stream))
          using(var form=new Form())
          using(var timer=new Timer()){
            form.Text="RunPorter - review ONE image before sending";
            form.StartPosition=FormStartPosition.CenterScreen;
            form.Size=new Size(860,620);
            form.TopMost=true;
            var preview=new PictureBox{Dock=DockStyle.Fill,Image=image,SizeMode=PictureBoxSizeMode.Zoom};
            var title=new TextBox{Dock=DockStyle.Top,Height=145,Text=context,Multiline=true,ReadOnly=true,ScrollBars=ScrollBars.Vertical};
            var allow=new Button{Text="Share this image once",DialogResult=DialogResult.Yes,Width=190};
            var deny=new Button{Text="Decline",DialogResult=DialogResult.Cancel,Width=125};
            var panel=new FlowLayoutPanel{Dock=DockStyle.Bottom,Height=42};
            panel.Controls.Add(deny); panel.Controls.Add(allow);
            form.Controls.Add(preview);form.Controls.Add(panel);form.Controls.Add(title);
            form.AcceptButton=deny; form.CancelButton=deny;
            elapsed.Restart();
            Func<bool> valid=()=> !peer.HasExited && DateTime.UtcNow<until &&
              elapsed.ElapsedMilliseconds<45000 && (screen || Visible(w,pid));
            timer.Interval=100;timer.Tick+=(s,e)=>{if(!valid())form.Close();};timer.Start();
            return form.ShowDialog()==DialogResult.Yes && valid() ? Convert.ToBase64String(bytes) : null;
          }
  }
}
'@
$dotnet=Join-Path $env:ProgramFiles 'dotnet\dotnet.exe'
$helper=Join-Path $PSScriptRoot 'out\RunPorter.Windows.dll'
if (!(Test-Path -LiteralPath $helper)) {throw 'Run Install.ps1 first'}
$window=[IntPtr]::Zero
if($TestWindow){
  $form=New-Object Windows.Forms.Form
  $form.Text='RunPorter - test window only'
  $form.Size=New-Object Drawing.Size(540,280)
  $banner=New-Object Windows.Forms.Label
  $banner.Dock='Fill'
  $banner.BackColor=[Drawing.Color]::MidnightBlue
  $banner.ForeColor=[Drawing.Color]::White
  $banner.Font=New-Object Drawing.Font('Segoe UI',26)
  $banner.TextAlign='MiddleCenter'
  $banner.Text='RunPorter / '+(Get-Random -Minimum 1000 -Maximum 10000)
  $form.Controls.Add($banner)
  $form.Show()
  $window=$form.Handle
  $target=Get-Process -Id $PID
} elseif($WindowProcessId) {
  $target=Get-Process -Id $WindowProcessId
  if($target.SessionId -ne (Get-Process -Id $PID).SessionId){throw 'Session mismatch'}
  $window=$target.MainWindowHandle
  if(!$window.ToInt64()){throw 'No main window'}
}
$until=[DateTime]::UtcNow.AddMinutes($Minutes)
Write-Host "Presenting $Label for $Workspace / $Project. Primary screen enabled: $AllowScreen. Close this window to stop."
while([DateTime]::UtcNow -lt $until){
  $start=New-Object Diagnostics.ProcessStartInfo
  $start.FileName=$dotnet
  $start.Arguments='"'+$helper+'" present '+$Pipe+' '+$DeviceSid
  $start.UseShellExecute=$false
  $start.CreateNoWindow=$true
  $start.RedirectStandardInput=$true
  $start.RedirectStandardOutput=$true
  $child=[Diagnostics.Process]::Start($start)
  try {
    $line=$child.StandardOutput.ReadLineAsync()
    while(!$line.IsCompleted) {
      [Windows.Forms.Application]::DoEvents()
      if([DateTime]::UtcNow -ge $until -or ($TestWindow -and $form.IsDisposed)){return}
      Start-Sleep -Milliseconds 100
    }
    if(!$line.Result){break}
    $query=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($line.Result)) | ConvertFrom-Json
    $response=@{requestId=$query.requestId;result=$null}
    $screen=$query.type -ceq 'screenshot'
    if(Test-ShareBinding $query){
      $available=($target -and !$target.HasExited -and $query.window -ceq $Label -and [ApprovedFrame]::Visible($window,$target.Id))
      if($query.type -ceq 'windows'){
        $items=@()
        if($available){$items+= $Label}
        $response.result=@{type='windows';windows=$items}
      } elseif(($screen -and $AllowScreen) -or ($query.type -ceq 'window_capture' -and $available)){
        $scope=if($screen){'PRIMARY SCREEN'}else{$Label}
        $message="Share $scope with the remote model only if safe.`r`nCaller: $Subject`r`nDevice: $DeviceId   Policy: $Revision   Generation: $($query.generation)`r`nWorkspace: $Workspace`r`nProject: $Project`r`nRequest: $($query.requestId)"
        $jpeg=[ApprovedFrame]::Preview($screen,$window,[int]$target.Id,$message,$child,$until)
        if($jpeg -and !$child.HasExited -and [DateTime]::UtcNow -lt $until){$response.result=@{type=$query.type;jpeg=$jpeg}}
      }
    }
    if($child.HasExited){continue}
    $json=ConvertTo-Json -InputObject $response -Compress -Depth 5
    $child.StandardInput.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
    $child.StandardInput.Close()
    [void]$child.WaitForExit(2500)
  } finally {
    if(!$child.HasExited){$child.Kill()}
    $child.Dispose()
  }
}
