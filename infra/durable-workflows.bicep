targetScope = 'resourceGroup'

// ============================================================================
// Web Agent Hub — Standalone Durable Functions Control Plane (Opt-In)
// ============================================================================
// Provisions a Flex Consumption Function App (FC1, Node.js 22, 0 Always Ready)
// paired with Durable Task Scheduler (Consumption) and System-Assigned Managed
// Identity RBAC. Decoupled from the SWA Free Interactive Plane.
// ============================================================================

@minLength(2)
@maxLength(32)
param environmentName string

param location string = resourceGroup().location

@minLength(4)
param resourceToken string

param storageAccountName string

@allowed(['dts_consumption', 'azure_storage'])
param durableBackend string = 'dts_consumption'

param functionAppName string = ''

param durableSchedulerName string = ''

@minLength(3)
@maxLength(45)
param taskHubName string = 'webagenthub'

@minLength(3)
@maxLength(63)
param ingressQueueName string = 'durable-wo-ingress'

@allowed([512, 2048, 4096])
param instanceMemoryMB int = 512

@minValue(40)
@maxValue(1000)
param maximumInstanceCount int = 40

var useDts = durableBackend == 'dts_consumption'
var shortToken = take(resourceToken, 8)
var effectiveFunctionAppName = !empty(functionAppName) ? functionAppName : 'wah-wf-${shortToken}'
var effectiveFlexPlanName = 'wah-wf-plan-${shortToken}'
var effectiveSchedulerName = !empty(durableSchedulerName) ? durableSchedulerName : 'wah-dts-${shortToken}'
var effectiveLogAnalyticsName = 'wah-wf-law-${shortToken}'
var effectiveAppInsightsName = 'wah-wf-ai-${shortToken}'
var deploymentContainerName = 'durable-workflows-deployments'

// Built-in Azure RBAC role definition IDs
var storageBlobDataOwnerRoleId = 'b7e6dc6d-f1e8-4753-8033-0f276bb0955b'
var storageTableDataContributorRoleId = '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3'
var storageQueueDataContributorRoleId = '974c5e8b-45b9-4653-ba55-5f855dd0fb88'
var durableTaskDataContributorRoleId = '0ad04412-c4d5-4796-b79c-f76d14c8d402'

var commonTags = {
  'azd-env-name': environmentName
  project: 'web-agent-hub'
  component: 'durable-workflows'
}

resource storageAccount 'Microsoft.Storage/storageAccounts@2023-05-01' existing = {
  name: storageAccountName
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' existing = {
  parent: storageAccount
  name: 'default'
}

resource deploymentContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobService
  name: deploymentContainerName
  properties: {
    publicAccess: 'None'
  }
}

resource queueService 'Microsoft.Storage/storageAccounts/queueServices@2023-05-01' = {
  parent: storageAccount
  name: 'default'
}

resource ingressQueue 'Microsoft.Storage/storageAccounts/queueServices/queues@2023-05-01' = {
  parent: queueService
  name: ingressQueueName
}

resource logAnalytics 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: effectiveLogAnalyticsName
  location: location
  properties: {
    sku: {
      name: 'PerGB2018'
    }
    retentionInDays: 30
    workspaceCapping: {
      dailyQuotaGb: json('0.5')
    }
  }
  tags: commonTags
}

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: effectiveAppInsightsName
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    WorkspaceResourceId: logAnalytics.id
    IngestionMode: 'LogAnalytics'
  }
  tags: commonTags
}

resource durableScheduler 'Microsoft.DurableTask/schedulers@2025-11-01' = if (useDts) {
  name: effectiveSchedulerName
  location: location
  properties: {
    ipAllowlist: [
      '0.0.0.0/0'
    ]
    sku: {
      name: 'Consumption'
    }
  }
  tags: commonTags
}

resource durableTaskHub 'Microsoft.DurableTask/schedulers/taskHubs@2025-11-01' = if (useDts) {
  parent: durableScheduler
  name: taskHubName
  properties: {}
}

resource flexPlan 'Microsoft.Web/serverfarms@2024-04-01' = {
  name: effectiveFlexPlanName
  location: location
  kind: 'functionapp'
  sku: {
    tier: 'FlexConsumption'
    name: 'FC1'
  }
  properties: {
    reserved: true
  }
  tags: commonTags
}

var baseFunctionAppSettings = [
  {
    name: 'AzureWebJobsStorage__accountName'
    value: storageAccount.name
  }
  {
    name: 'APPLICATIONINSIGHTS_CONNECTION_STRING'
    value: appInsights.properties.ConnectionString
  }
  {
    name: 'DURABLE_BACKEND'
    value: durableBackend
  }
  {
    name: 'TASKHUB_NAME'
    value: taskHubName
  }
  {
    name: 'HUB_STORAGE_ACCOUNT_NAME'
    value: storageAccount.name
  }
  {
    name: 'HUB_STORAGE_BLOB_ENDPOINT'
    value: storageAccount.properties.primaryEndpoints.blob
  }
  {
    name: 'HUB_STORAGE_TABLE_ENDPOINT'
    value: storageAccount.properties.primaryEndpoints.table
  }
  {
    name: 'HUB_STORAGE_QUEUE_ENDPOINT'
    value: storageAccount.properties.primaryEndpoints.queue
  }
  {
    name: 'HUB_DURABLE_INGRESS_QUEUE'
    value: ingressQueue.name
  }
]

var dtsEndpoint = useDts ? (durableScheduler.?properties.?endpoint ?? '') : ''

var backendFunctionAppSettings = useDts ? [
  {
    name: 'DURABLE_TASK_SCHEDULER_CONNECTION_STRING'
    value: 'Endpoint=${dtsEndpoint};Authentication=ManagedIdentity'
  }
  {
    name: 'DTS_ENDPOINT'
    value: dtsEndpoint
  }
] : [
  {
    name: 'AzureFunctionsJobHost__extensions__durableTask__storageProvider__type'
    value: 'AzureStorage'
  }
  {
    name: 'AzureFunctionsJobHost__extensions__durableTask__storageProvider__connectionStringName'
    value: 'AzureWebJobsStorage'
  }
  {
    name: 'AzureFunctionsJobHost__extensions__durableTask__storageProvider__maxQueuePollingInterval'
    value: '00:00:30'
  }
]

resource functionApp 'Microsoft.Web/sites@2024-04-01' = {
  name: effectiveFunctionAppName
  location: location
  kind: 'functionapp,linux'
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    serverFarmId: flexPlan.id
    httpsOnly: true
    functionAppConfig: {
      deployment: {
        storage: {
          type: 'blobContainer'
          value: '${storageAccount.properties.primaryEndpoints.blob}${deploymentContainer.name}'
          authentication: {
            type: 'SystemAssignedIdentity'
          }
        }
      }
      // 0 Always Ready instances (scale-to-zero) to stay within budget envelope.
      scaleAndConcurrency: {
        maximumInstanceCount: maximumInstanceCount
        instanceMemoryMB: instanceMemoryMB
      }
      runtime: {
        name: 'node'
        version: '22'
      }
    }
    siteConfig: {
      minTlsVersion: '1.2'
      ftpsState: 'Disabled'
      appSettings: concat(baseFunctionAppSettings, backendFunctionAppSettings)
    }
  }
  tags: union(commonTags, {
    'azd-service-name': 'workflows'
  })
}

resource storageBlobDataOwnerAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storageAccount.id, functionApp.id, storageBlobDataOwnerRoleId)
  scope: storageAccount
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageBlobDataOwnerRoleId)
    principalId: functionApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource storageTableDataContributorAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storageAccount.id, functionApp.id, storageTableDataContributorRoleId)
  scope: storageAccount
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageTableDataContributorRoleId)
    principalId: functionApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource storageQueueDataContributorAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storageAccount.id, functionApp.id, storageQueueDataContributorRoleId)
  scope: storageAccount
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', storageQueueDataContributorRoleId)
    principalId: functionApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource durableTaskDataContributorAssignment 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (useDts) {
  name: guid(durableScheduler.id, functionApp.id, durableTaskDataContributorRoleId)
  scope: durableScheduler
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', durableTaskDataContributorRoleId)
    principalId: functionApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

output functionAppName string = functionApp.name
output functionAppUrl string = 'https://${functionApp.properties.defaultHostName}'
output functionAppPrincipalId string = functionApp.identity.principalId
output durableBackend string = durableBackend
output durableSchedulerName string = useDts ? durableScheduler.name : ''
output durableSchedulerEndpoint string = dtsEndpoint
output taskHubName string = useDts ? durableTaskHub.name : taskHubName
output ingressQueueName string = ingressQueue.name
