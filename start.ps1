$ErrorActionPreference = 'Stop'
$oldUser = $env:SHOP_DB_USER
$oldPassword = $env:SHOP_DB_PASSWORD
Push-Location -LiteralPath $PSScriptRoot
try {
    if (-not $env:SHOP_DB_USER) {
        $env:SHOP_DB_USER = Read-Host 'MySQL username'
    }
    if (-not (Test-Path Env:SHOP_DB_PASSWORD)) {
        $secret = Read-Host 'MySQL password' -AsSecureString
        $env:SHOP_DB_PASSWORD = [System.Net.NetworkCredential]::new('', $secret).Password
    }
    mvn spring-boot:run
    if ($LASTEXITCODE -ne 0) { throw 'Maven or the application exited with an error.' }
} finally {
    $env:SHOP_DB_USER = $oldUser
    $env:SHOP_DB_PASSWORD = $oldPassword
    Pop-Location
}
