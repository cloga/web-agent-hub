targetScope = 'subscription'

// ============================================================================
// Web Agent Hub — Subscription-scoped Azure Deployment (Bicep + azd)
// ============================================================================
// Minimum RBAC required:
//   - Subscription-scoped deploy (`azd up` / `az deployment sub create`):
//       `Contributor` on the target Azure Subscription (creates RG + resources).
//       Subscription `Owner` is NOT required when `enableDurableWorkflows=false`.
//   - Resource-Group-scoped deploy (`az deployment group create -f infra/resources.bicep`):
//       `Contributor` on a single pre-existing Resource Group only.
//   - Opt-in Durable Workflows (`enableDurableWorkflows=true`):
//       Also requires `Role Based Access Control Administrator` or `User Access
//       Administrator` (or `Owner`) on the target scope to assign Managed Identity roles.
// ============================================================================

@minLength(2)
@maxLength(32)
@description('Environment name used for resource naming (e.g. dev, prod, personal).')
param environmentName string = 'web-agent-hub'

@description('Azure region for Resource Group, Storage, Web PubSub, and Static Web App. Use an SWA-supported region such as eastasia, westus2, eastus2, centralus, or westeurope.')
param location string = 'eastasia'

@description('Optional Resource Group name override. Defaults to rg-<environmentName>.')
param resourceGroupName string = ''

@description('GitHub username allowed to sign in as Hub Owner via SWA built-in GitHub auth (/.auth/login/github).')
param ownerGithubLogin string = ''

@allowed(['owner', 'family'])
@description('Default member preset when HUB_MEMBERS_JSON is not set. Use "owner" for single-owner deployments.')
param memberPreset string = 'owner'

@description('Optional custom domain (e.g. hub.example.com) to include in Blob CORS and HUB_PUBLIC_URL.')
param customDomain string = ''

@description('Optional HTTPS reverse-proxy origin for large (>15 MB) Blob downloads (e.g. https://files.example.com).')
param blobPublicBaseUrl string = ''

@description('Optional initial host ID when provisioning an initial static host token.')
param initialHostId string = 'my-copilot'

@secure()
@minLength(16)
@description('CSPRNG session signing secret (>= 16 chars) for HUB_SESSION_SECRET. Generated automatically by azd preprovision hook.')
param hubSessionSecret string

@secure()
@description('Optional CSPRNG initial host token wired into HUB_HOST_TOKENS_JSON. Leave empty to pair hosts exclusively via one-time pairing codes or Admin UI.')
param initialHostToken string = ''

@description('Optional Storage Account name override (3-24 lowercase alphanumeric). Leave empty to auto-generate a dedicated account.')
param storageAccountName string = ''

@description('Optional Web PubSub name override. Leave empty to auto-generate.')
param webPubSubName string = ''

@allowed(['Free_F1', 'Standard_S1'])
@description('Azure Web PubSub SKU. Defaults to Free_F1 (limit 1 per subscription). Set to Standard_S1 for parallel same-subscription smoke testing via azd up / azd down.')
param webPubSubSku string = 'Free_F1'

@description('Optional Static Web App name override. Leave empty to auto-generate.')
param staticWebAppName string = ''

@description('Opt-in to provision the standalone Azure Durable Functions Flex Consumption + DTS control plane. Defaults to false so open-source SWA Free deployments stay $0 and unchanged.')
param enableDurableWorkflows bool = false

@allowed(['dts_consumption', 'azure_storage'])
@description('Durable Functions backend when enableDurableWorkflows is true. Defaults to Durable Task Scheduler (Consumption).')
param durableBackend string = 'dts_consumption'

@description('Optional Azure region override for Durable Functions + DTS resources. Leave empty to use location.')
param durableLocation string = ''

var effectiveRgName = !empty(resourceGroupName) ? resourceGroupName : 'rg-${environmentName}'

resource rg 'Microsoft.Resources/resourceGroups@2024-03-01' = {
  name: effectiveRgName
  location: location
  tags: {
    'azd-env-name': environmentName
    project: 'web-agent-hub'
  }
}

module resources './resources.bicep' = {
  name: 'web-agent-hub-resources'
  scope: rg
  params: {
    environmentName: environmentName
    location: location
    ownerGithubLogin: ownerGithubLogin
    memberPreset: memberPreset
    customDomain: customDomain
    blobPublicBaseUrl: blobPublicBaseUrl
    initialHostId: initialHostId
    hubSessionSecret: hubSessionSecret
    initialHostToken: initialHostToken
    storageAccountName: storageAccountName
    webPubSubName: webPubSubName
    webPubSubSku: webPubSubSku
    staticWebAppName: staticWebAppName
    enableDurableWorkflows: enableDurableWorkflows
    durableBackend: durableBackend
    durableLocation: durableLocation
  }
}

output HUB_URL string = resources.outputs.hubUrl
output RESOURCE_GROUP_NAME string = rg.name
output STATIC_WEB_APP_NAME string = resources.outputs.staticWebAppName
output WEB_PUBSUB_NAME string = resources.outputs.webPubSubName
output STORAGE_ACCOUNT_NAME string = resources.outputs.storageAccountName
output INITIAL_HOST_ID string = resources.outputs.initialHostId
output DURABLE_WORKFLOWS_ENABLED bool = resources.outputs.durableWorkflowsEnabled
output DURABLE_FUNCTION_APP_NAME string = resources.outputs.durableFunctionAppName
output DURABLE_FUNCTION_APP_URL string = resources.outputs.durableFunctionAppUrl
output DURABLE_SCHEDULER_ENDPOINT string = resources.outputs.durableSchedulerEndpoint
output DURABLE_TASK_HUB_NAME string = resources.outputs.durableTaskHubName
output CLEANUP_COMMAND string = 'az group delete --name ${rg.name} --yes --no-wait'
