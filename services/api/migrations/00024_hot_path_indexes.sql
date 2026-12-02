-- Indexes for account erasure, suspension and grant lookups.
-- +goose Up
CREATE INDEX "Machine_ownerUserId_idx" ON public."Machine" USING btree ("ownerUserId");
CREATE INDEX "RefreshToken_deviceId_idx" ON public."RefreshToken" USING btree ("deviceId");
CREATE INDEX "AuthKey_createdByUserId_idx" ON public."AuthKey" USING btree ("createdByUserId");
CREATE INDEX "DeviceAuthRequest_userId_idx" ON public."DeviceAuthRequest" USING btree ("userId");
CREATE INDEX "KeyGrant_granteeUserId_idx" ON public."KeyGrant" USING btree ("granteeUserId");
CREATE INDEX "KeyGrant_granteeDeviceId_idx" ON public."KeyGrant" USING btree ("granteeDeviceId");

-- +goose Down
DROP INDEX public."KeyGrant_granteeDeviceId_idx";
DROP INDEX public."KeyGrant_granteeUserId_idx";
DROP INDEX public."DeviceAuthRequest_userId_idx";
DROP INDEX public."AuthKey_createdByUserId_idx";
DROP INDEX public."RefreshToken_deviceId_idx";
DROP INDEX public."Machine_ownerUserId_idx";
