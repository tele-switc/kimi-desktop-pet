' Kimi desktop pet watchdog: auto-launch pet when Kimi Code desktop is running.
' Hidden, no console window. appDir passed as argument 1 by installer.
Option Explicit

Dim shell, fso, WMI, procList, proc, petExe, appDir, checkKimi, settingsFile, autostart
Dim ts, line, petRunning, petList, p2, sa, args
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
Set WMI = GetObject("winmgmts:\\.\root\cimv2")
Set args = WScript.Arguments

appDir = fso.GetParentFolderName(WScript.ScriptFullName)
If args.Count > 0 Then
    If fso.FolderExists(args(0)) Then appDir = args(0)
End If
petExe = appDir & "\node_modules\electron\dist\electron.exe"

settingsFile = shell.ExpandEnvironmentStrings("%APPDATA%") & "\kimi-desktop-pet\settings.json"
autostart = True
If fso.FileExists(settingsFile) Then
    Set ts = fso.OpenTextFile(settingsFile, 1, True)
    Do While Not ts.AtEndOfStream
        line = ts.ReadLine
        If InStr(line, """petFollowDesktop""") > 0 And InStr(line, "false") > 0 Then autostart = False
    Loop
    ts.Close
End If
If Not autostart Then WScript.Quit

Do While True
    If fso.FileExists(petExe) Then
        checkKimi = False
        Set procList = WMI.ExecQuery("SELECT Name, ExecutablePath FROM Win32_Process WHERE Name = 'Kimi Code.exe'")
        For Each proc In procList
            If Not IsNull(proc.ExecutablePath) Then
                If InStr(proc.ExecutablePath, "Kimi Code") > 0 Then
                    checkKimi = True
                    Exit For
                End If
            End If
        Next
        If checkKimi Then
            petRunning = False
            Set petList = WMI.ExecQuery("SELECT CommandLine FROM Win32_Process WHERE Name = 'electron.exe'")
            For Each p2 In petList
                If Not IsNull(p2.CommandLine) Then
                    If InStr(p2.CommandLine, "kimi-desktop-pet") > 0 And InStr(p2.CommandLine, "--type=") = 0 Then
                        petRunning = True
                        Exit For
                    End If
                End If
            Next
            If Not petRunning Then
                Set sa = CreateObject("Shell.Application")
                sa.ShellExecute petExe, appDir, appDir, "open", 0
            End If
        End If
    End If
    WScript.Sleep 3000
Loop
