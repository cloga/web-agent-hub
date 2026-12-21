targetScope = 'resourceGroup'

// ============================================================================
// Web Agent Hub — Resource-Group-scoped Resources
// ============================================================================
// Managed Identity Note:
//   Azure Static Web Apps (Free SKU) Managed Functions do NOT support
//   System-Assigned or User-Assigned Managed Identity (Azure platform limit;
//   Managed Identity requires SWA Standard SKU + BYO Azure Functions).
//   To stay within the Free tier while avoiding plaintext secret exposure on
//   the CLI, Storage and Web PubSub connection strings are resolved server-side
//   inside ARM via listKeys() directly into SWA `appsettings`.
// ============================================================================

@minLength(2)
@maxLength(32)
param environmentName string = 'web-agent-hub'

param location string = resourceGroup().location

param ownerGithubLogin string = ''

@allowed(['owner', 'family'])
param memberPreset string = 'owner'

param customDomain string = ''

param blobPublicBaseUrl string = ''

param initialHostId string = 'my-copilot'

@secure()
@minLength(16)
param hubSessionSecret string

@secure()
param initialHostToken string = ''

param storageAccountName string = ''
param webPubSubName string = ''

@allowed(['Free_F1', 'Standard_S1'])
param webPubSubSku string = 'Free_F1'

param staticWebAppName string = ''

@description('Opt-in to provision the standalone Azure Durable Functions Flex Consumption + DTS control plane. Defaults to false so open-source SWA Free deployments stay $0 and unchanged.')
param enableDurableWorkflows bool = false

@allowed(['dts_consumption', 'azure_storage'])
@description('Durable Functions backend when enableDurableWorkflows is true. Defaults to Durable Task Scheduler (Consumption).')
param durableBackend string = 'dts_consumption'

@description('Optional Azure region override for Durable Functions + DTS resources. Defaults to the Resource Group location.')
param durableLocation string = ''

var resourceToken = toLower(uniqueString(subscription().id, resourceGroup().id, environmentName))
var effectiveStorageName = !empty(storageAccountName) ? toLower(storageAccountName) : 'wahst${take(resourceToken, 10)}'
var effectiveWebPubSubName = !empty(webPubSubName) ? webPubSubName : 'wah-wps-${take(resourceToken, 8)}'
var effectiveSwaName = !empty(staticWebAppName) ? staticWebAppName : 'wah-swa-${take(resourceToken, 8)}'
var webPubSubTier = webPubSubSku == 'Standard_S1' ? 'Standard' : 'Free'

var blobContainerName = 'web-agent-hub'
var tableNames = [
  'WebAgentHubHosts'
  'WebAgentHubSessions'
  'WebAgentHubMessages'
  'WebAgentHubAuth'
]

resource storageAccount 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: effectiveStorageName
  location: location
  sku: {
    name: 'Standard_LRS'
  }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    supportsHttpsTrafficOnly: true
    allowSharedKeyAccess: true
  }
  tags: {
    'azd-env-name': environmentName
    project: 'web-agent-hub'
  }
}

resource tableService 'Microsoft.Storage/storageAccounts/tableServices@2023-05-01' = {
  parent: storageAccount
  name: 'default'
}

resource hubTables 'Microsoft.Storage/storageAccounts/tableServices/tables@2023-05-01' = [for tbl in tableNames: {
  parent: tableService
  name: tbl
}]

resource webPubSub 'Microsoft.SignalRService/webPubSub@2024-03-01' = {
  name: effectiveWebPubSubName
  location: location
  sku: {
    name: webPubSubSku
    tier: webPubSubTier
    capacity: 1
  }
  properties: {
    tls: {
      clientCertEnabled: false
    }
    publicNetworkAccess: 'Enabled'
  }
  tags: {
    'azd-env-name': environmentName
    project: 'web-agent-hub'
  }
}

resource staticWebApp 'Microsoft.Web/staticSites@2023-12-01' = {
  name: effectiveSwaName
  location: location
  sku: {
    name: 'Free'
    tier: 'Free'
  }
  properties: {
    stagingEnvironmentPolicy: 'Enabled'
    allowConfigFileUpdates: true
    enterpriseGradeCdnStatus: 'Disabled'
  }
  tags: {
    'azd-env-name': environmentName
    'azd-service-name': 'web'
    project: 'web-agent-hub'
  }
}

var swaOrigin = 'https://${staticWebApp.properties.defaultHostname}'
var corsOrigins = !empty(customDomain) ? [swaOrigin, 'https://${customDomain}'] : [swaOrigin]
var publicHubUrl = !empty(customDomain) ? 'https://${customDomain}' : swaOrigin

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storageAccount
  name: 'default'
  properties: {
    cors: {
      corsRules: [
        {
          allowedOrigins: corsOrigins
          allowedMethods: [
            'GET'
            'HEAD'
            'OPTIONS'
            'PUT'
          ]
          allowedHeaders: [
            'content-type'
            'content-length'
            'x-ms-blob-type'
            'x-ms-meta-*'
          ]
          exposedHeaders: [
            'etag'
            'x-ms-request-id'
          ]
          maxAgeInSeconds: 3600
        }
      ]
    }
  }
}

resource blobContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: blobContainerName
  properties: {
    publicAccess: 'None'
  }
}

var storageConnectionString = 'DefaultEndpointsProtocol=https;AccountName=${storageAccount.name};AccountKey=${storageAccount.listKeys().keys[0].value};EndpointSuffix=${environment().suffixes.storage}'
var webPubSubConnectionString = webPubSub.listKeys().primaryConnectionString

var baseAppSettings = {
  WEB_PUBSUB_CONNECTION_STRING: webPubSubConnectionString
  WEB_PUBSUB_HUB: 'agenthub'
  HUB_STORAGE_CONNECTION_STRING: storageConnectionString
  HUB_BLOB_CONTAINER: blobContainerName
  HUB_SESSION_SECRET: hubSessionSecret
  HUB_MEMBER_PRESET: memberPreset
  HUB_PUBLIC_URL: publicHubUrl
  HUB_TRUST_SWA_PRINCIPAL: '1'
}

var ownerAppSetting = !empty(ownerGithubLogin) ? { HUB_OWNER_GITHUB_LOGIN: ownerGithubLogin } : {}
var blobBaseUrlSetting = !empty(blobPublicBaseUrl) ? { HUB_BLOB_PUBLIC_BASE_URL: blobPublicBaseUrl } : {}
var hostTokensSetting = !empty(initialHostToken) ? { HUB_HOST_TOKENS_JSON: '{"${initialHostId}":"${initialHostToken}"}' } : {}

resource swaAppSettings 'Microsoft.Web/staticSites/config@2023-12-01' = {
  parent: staticWebApp
  name: 'appsettings'
  properties: union(baseAppSettings, ownerAppSetting, blobBaseUrlSetting, hostTokensSetting)
}

module durableWorkflows './durable-workflows.bicep' = if (enableDurableWorkflows) {
  name: 'web-agent-hub-durable-workflows'
  params: {
    environmentName: environmentName
    location: !empty(durableLocation) ? durableLocation : location
    resourceToken: resourceToken
    storageAccountName: storageAccount.name
    durableBackend: durableBackend
  }
  dependsOn: [
    blobService
  ]
}

output hubUrl string = publicHubUrl
output defaultHostname string = staticWebApp.properties.defaultHostname
output staticWebAppName string = staticWebApp.name
output webPubSubName string = webPubSub.name
output storageAccountName string = storageAccount.name
output initialHostId string = initialHostId
output durableWorkflowsEnabled bool = enableDurableWorkflows
output durableFunctionAppName string = enableDurableWorkflows ? (durableWorkflows.?outputs.?functionAppName ?? '') : ''
output durableFunctionAppUrl string = enableDurableWorkflows ? (durableWorkflows.?outputs.?functionAppUrl ?? '') : ''
output durableSchedulerEndpoint string = enableDurableWorkflows ? (durableWorkflows.?outputs.?durableSchedulerEndpoint ?? '') : ''
output durableTaskHubName string = enableDurableWorkflows ? (durableWorkflows.?outputs.?taskHubName ?? '') : ''
