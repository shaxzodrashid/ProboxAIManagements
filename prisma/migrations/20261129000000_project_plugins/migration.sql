CREATE TABLE "ProjectPlugin" (
  "id" TEXT PRIMARY KEY, "projectId" TEXT NOT NULL REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "selector" TEXT NOT NULL, "version" TEXT NOT NULL, "inventory" JSONB NOT NULL,
  "approvals" JSONB NOT NULL DEFAULT '[]', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ProjectPlugin_projectId_selector_key" ON "ProjectPlugin"("projectId","selector");
CREATE TABLE "ProjectPluginCredential" (
  "pluginId" TEXT NOT NULL REFERENCES "ProjectPlugin"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "dependency" TEXT NOT NULL, "sealed" TEXT NOT NULL, PRIMARY KEY ("pluginId","userId","dependency")
);
ALTER TABLE "ProboxAiSession" ADD COLUMN "pluginProfile" TEXT;
CREATE TABLE "ProjectPluginMaterialization" (
  "projectId" TEXT NOT NULL REFERENCES "Project"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "userId" TEXT NOT NULL, "selector" TEXT NOT NULL, "installationId" TEXT NOT NULL, "packagePath" TEXT NOT NULL,
  "servers" JSONB NOT NULL, "remote" BOOLEAN NOT NULL, PRIMARY KEY ("projectId","userId","selector")
);
