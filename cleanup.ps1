Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 500
$remaining = Get-Process electron -ErrorAction SilentlyContinue
if ($remaining) {
    Write-Output "Remaining electron processes: $($remaining.Count)"
} else {
    Write-Output "All electron processes cleanly stopped."
}
