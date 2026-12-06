' Creates an "Insurance Back Office" shortcut on your Desktop that opens the
' back office desktop app (its own window, no browser needed). Double-click
' this file once; you can delete it afterwards if you like.
Set objShell = CreateObject("WScript.Shell")
Set objFSO = CreateObject("Scripting.FileSystemObject")

strProjectDir = objFSO.GetParentFolderName(WScript.ScriptFullName)
strDesktop = objShell.SpecialFolders("Desktop")

Set objShortcut = objShell.CreateShortcut(strDesktop & "\Insurance Back Office.lnk")
' Points at the launcher so any one-time update steps run before the app opens.
objShortcut.TargetPath = strProjectDir & "\Start Back Office (Desktop).bat"
objShortcut.WorkingDirectory = strProjectDir
objShortcut.IconLocation = strProjectDir & "\assets\icon.ico"
objShortcut.Description = "Open the Insurance back office desktop app"
objShortcut.WindowStyle = 7  ' start the launcher window minimised
objShortcut.Save

MsgBox "Shortcut created on your Desktop: 'Insurance Back Office'." & vbCrLf & vbCrLf & _
  "Double-click it to open the back office in its own window." & vbCrLf & _
  "Member portal (while the app is running): http://localhost:4717/portal", vbInformation, "Insurance Platform"
