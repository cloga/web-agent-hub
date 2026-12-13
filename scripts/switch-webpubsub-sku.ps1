param(
  [ValidateSet('Free_F1', 'Standard_S1')]
  [string]$Sku = 'Free_F1',
  [string]$Name,
  [string]$ResourceGroup
)

$ErrorActionPreference = 'Stop'
if ([string]::IsNullOrWhiteSpace($Name) -or [string]::IsNullOrWhiteSpace($ResourceGroup)) {
  throw 'Usage: switch-webpubsub-sku.ps1 -Name <pubsub-name> -ResourceGroup <resource-group> [-Sku Free_F1|Standard_S1]'
}

Write-Host "Switching Azure Web PubSub '$Name' in '$ResourceGroup' to $Sku..."
az webpubsub update `
  --name $Name `
  --resource-group $ResourceGroup `
  --sku $Sku `
  --query "{name:name, sku:sku.name, provisioningState:provisioningState}" `
  -o json
if ($LASTEXITCODE -ne 0) { throw "Azure Web PubSub update failed with exit code $LASTEXITCODE." }
