# Older install instructions fetch this file from the main branch. The installer itself is a
# release asset, with the release public key filled in; this forwards to the latest one.
Invoke-RestMethod 'https://github.com/axelekwall/wowget/releases/latest/download/install.ps1' | Invoke-Expression
