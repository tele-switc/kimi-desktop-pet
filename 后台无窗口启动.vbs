Set ws = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
currentDir = fso.GetParentFolderName(WScript.ScriptFullName)
electronPath = currentDir & "\node_modules\electron\dist\electron.exe"
ws.CurrentDirectory = currentDir
ws.Run """" & electronPath & """ """ & currentDir & """", 1, False
