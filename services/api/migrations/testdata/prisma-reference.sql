--
-- PostgreSQL database dump
--

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: pgcrypto; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: ArchiveChunk; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."ArchiveChunk" (
    "archiveId" text NOT NULL,
    index integer NOT NULL,
    "keyId" integer DEFAULT 0 NOT NULL,
    "objectKey" text NOT NULL,
    nonce text DEFAULT ''::text NOT NULL,
    size integer DEFAULT 0 NOT NULL,
    confirmed boolean DEFAULT false NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "confirmedAt" timestamp(3) without time zone
);

--
-- Name: ArchiveKeyWrap; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."ArchiveKeyWrap" (
    "archiveId" text NOT NULL,
    "keyId" integer DEFAULT 0 NOT NULL,
    recipient text NOT NULL,
    boxed text NOT NULL,
    nonce text NOT NULL,
    "senderPublicKey" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: AuthKey; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."AuthKey" (
    id text NOT NULL,
    "tokenHash" text NOT NULL,
    "workspaceId" text NOT NULL,
    "createdByUserId" text NOT NULL,
    role text NOT NULL,
    name text NOT NULL,
    "maxUses" integer DEFAULT 1 NOT NULL,
    uses integer DEFAULT 0 NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "revokedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: AuthorizationFloor; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."AuthorizationFloor" (
    "principalKind" text NOT NULL,
    "principalId" text NOT NULL,
    epoch bigint NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

--
-- Name: Device; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Device" (
    id text NOT NULL,
    "userId" text NOT NULL,
    "publicKey" text NOT NULL,
    kind text NOT NULL,
    name text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "revokedAt" timestamp(3) without time zone
);

--
-- Name: DeviceAuthRequest; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."DeviceAuthRequest" (
    id text NOT NULL,
    "deviceCodeHash" text NOT NULL,
    "userCode" text NOT NULL,
    status text NOT NULL,
    "deviceKind" text NOT NULL,
    "devicePublicKey" text,
    "userId" text,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: EmailVerification; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."EmailVerification" (
    "tokenHash" text NOT NULL,
    "userId" text NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "consumedAt" timestamp(3) without time zone
);

--
-- Name: Invite; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Invite" (
    code text NOT NULL,
    kind text NOT NULL,
    "createdByUserId" text NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "usedByPrincipalId" text
);

--
-- Name: KeyGrant; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."KeyGrant" (
    "machineId" text NOT NULL,
    scope text NOT NULL,
    "sessionId" text DEFAULT ''::text NOT NULL,
    "granteeUserId" text NOT NULL,
    "boxedKey" text NOT NULL,
    nonce text NOT NULL,
    "senderPublicKey" text NOT NULL,
    "granteeDeviceId" text DEFAULT ''::text NOT NULL,
    "keyId" integer DEFAULT 0 NOT NULL
);

--
-- Name: LifecycleOutboxCursor; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."LifecycleOutboxCursor" (
    consumer text NOT NULL,
    "position" text NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL
);

--
-- Name: Machine; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Machine" (
    id text NOT NULL,
    "publicKey" text NOT NULL,
    name text NOT NULL,
    "ownerUserId" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "lastSeenAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "workspaceId" text,
    "fenceEpoch" integer DEFAULT 0 NOT NULL,
    "fenceWriterId" text,
    "fenceClaimedAt" timestamp(3) without time zone,
    "fenceConflictCount" integer DEFAULT 0 NOT NULL,
    "fenceConflictAt" timestamp(3) without time zone
);

--
-- Name: MachineFence; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."MachineFence" (
    "machineId" text NOT NULL,
    "fenceEpoch" integer DEFAULT 0 NOT NULL,
    "fenceWriterId" text,
    "fenceClaimedAt" timestamp(3) without time zone,
    "fenceConflictCount" integer DEFAULT 0 NOT NULL,
    "fenceConflictAt" timestamp(3) without time zone
);

--
-- Name: OrgRecoveryShare; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."OrgRecoveryShare" (
    id text NOT NULL,
    "workspaceId" text NOT NULL,
    "adminDeviceId" text NOT NULL,
    threshold integer NOT NULL,
    "totalShares" integer NOT NULL,
    "sealedShare" text NOT NULL,
    nonce text NOT NULL,
    "senderPublicKey" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "orgRecoveryPublicKey" text
);

--
-- Name: ProjectCheckout; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."ProjectCheckout" (
    id text NOT NULL,
    "projectId" text NOT NULL,
    "machineId" text NOT NULL,
    path text NOT NULL,
    "daemonProjectId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: RecoveryShare; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."RecoveryShare" (
    id text NOT NULL,
    "userId" text NOT NULL,
    "guardianDeviceId" text NOT NULL,
    threshold integer NOT NULL,
    "totalShares" integer NOT NULL,
    "sealedShare" text NOT NULL,
    nonce text NOT NULL,
    "senderPublicKey" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: RefreshToken; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."RefreshToken" (
    "tokenHash" text NOT NULL,
    "userId" text NOT NULL,
    "deviceId" text,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "revokedAt" timestamp(3) without time zone,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: Session; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Session" (
    id text NOT NULL,
    "machineId" text NOT NULL,
    status text NOT NULL,
    "encryptedMeta" text NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "projectId" text,
    "checkoutId" text,
    state text DEFAULT 'occupied'::text NOT NULL
);

--
-- Name: SessionArchive; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."SessionArchive" (
    id text NOT NULL,
    "sessionId" text NOT NULL,
    "workspaceId" text NOT NULL,
    "ownerUserId" text NOT NULL,
    vendor text NOT NULL,
    status text NOT NULL,
    "chunkCount" integer DEFAULT 0 NOT NULL,
    "totalBytes" bigint DEFAULT 0 NOT NULL,
    "parentSessionId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "updatedAt" timestamp(3) without time zone NOT NULL,
    "machineId" text,
    "currentKeyId" integer DEFAULT 0 NOT NULL,
    "lastRotationId" text
);

--
-- Name: Share; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Share" (
    "machineId" text NOT NULL,
    "userId" text NOT NULL,
    role text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: User; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."User" (
    id text NOT NULL,
    "displayName" text NOT NULL,
    "isAdmin" boolean DEFAULT false NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    email text,
    "emailVerifiedAt" timestamp(3) without time zone,
    "passwordHash" text,
    "recoveryCodeWrap" text,
    "recoveryPublicKey" text
);

--
-- Name: UserRecoveryWrap; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."UserRecoveryWrap" (
    "userId" text NOT NULL,
    "deviceId" text NOT NULL,
    boxed text NOT NULL,
    nonce text NOT NULL,
    "senderPublicKey" text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: Workspace; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."Workspace" (
    id text NOT NULL,
    name text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL,
    "archiveEnabled" boolean DEFAULT false NOT NULL,
    "archiveRetentionDays" integer DEFAULT 0 NOT NULL,
    "orgRecoveryPublicKey" text,
    "recoveryMode" text DEFAULT 'none'::text NOT NULL
);

--
-- Name: WorkspaceInvite; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."WorkspaceInvite" (
    code text NOT NULL,
    "workspaceId" text NOT NULL,
    role text NOT NULL,
    "createdByUserId" text NOT NULL,
    "expiresAt" timestamp(3) without time zone NOT NULL,
    "usedByUserId" text,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: WorkspaceMember; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."WorkspaceMember" (
    "workspaceId" text NOT NULL,
    "userId" text NOT NULL,
    role text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: WorkspaceProject; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."WorkspaceProject" (
    id text NOT NULL,
    "workspaceId" text NOT NULL,
    name text NOT NULL,
    "createdAt" timestamp(3) without time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
);

--
-- Name: WorkspaceProjectMember; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public."WorkspaceProjectMember" (
    "projectId" text NOT NULL,
    "userId" text NOT NULL,
    role text NOT NULL
);

--
-- Name: ArchiveChunk ArchiveChunk_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."ArchiveChunk"
    ADD CONSTRAINT "ArchiveChunk_pkey" PRIMARY KEY ("archiveId", index);

--
-- Name: ArchiveKeyWrap ArchiveKeyWrap_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."ArchiveKeyWrap"
    ADD CONSTRAINT "ArchiveKeyWrap_pkey" PRIMARY KEY ("archiveId", "keyId", recipient);

--
-- Name: AuthKey AuthKey_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."AuthKey"
    ADD CONSTRAINT "AuthKey_pkey" PRIMARY KEY (id);

--
-- Name: AuthorizationFloor AuthorizationFloor_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."AuthorizationFloor"
    ADD CONSTRAINT "AuthorizationFloor_pkey" PRIMARY KEY ("principalKind", "principalId");

--
-- Name: DeviceAuthRequest DeviceAuthRequest_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."DeviceAuthRequest"
    ADD CONSTRAINT "DeviceAuthRequest_pkey" PRIMARY KEY (id);

--
-- Name: Device Device_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Device"
    ADD CONSTRAINT "Device_pkey" PRIMARY KEY (id);

--
-- Name: EmailVerification EmailVerification_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."EmailVerification"
    ADD CONSTRAINT "EmailVerification_pkey" PRIMARY KEY ("tokenHash");

--
-- Name: Invite Invite_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Invite"
    ADD CONSTRAINT "Invite_pkey" PRIMARY KEY (code);

--
-- Name: KeyGrant KeyGrant_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."KeyGrant"
    ADD CONSTRAINT "KeyGrant_pkey" PRIMARY KEY ("machineId", scope, "sessionId", "granteeUserId", "granteeDeviceId", "keyId");

--
-- Name: LifecycleOutboxCursor LifecycleOutboxCursor_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."LifecycleOutboxCursor"
    ADD CONSTRAINT "LifecycleOutboxCursor_pkey" PRIMARY KEY (consumer);

--
-- Name: MachineFence MachineFence_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."MachineFence"
    ADD CONSTRAINT "MachineFence_pkey" PRIMARY KEY ("machineId");

--
-- Name: Machine Machine_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Machine"
    ADD CONSTRAINT "Machine_pkey" PRIMARY KEY (id);

--
-- Name: OrgRecoveryShare OrgRecoveryShare_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."OrgRecoveryShare"
    ADD CONSTRAINT "OrgRecoveryShare_pkey" PRIMARY KEY (id);

--
-- Name: ProjectCheckout ProjectCheckout_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."ProjectCheckout"
    ADD CONSTRAINT "ProjectCheckout_pkey" PRIMARY KEY (id);

--
-- Name: RecoveryShare RecoveryShare_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."RecoveryShare"
    ADD CONSTRAINT "RecoveryShare_pkey" PRIMARY KEY (id);

--
-- Name: RefreshToken RefreshToken_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."RefreshToken"
    ADD CONSTRAINT "RefreshToken_pkey" PRIMARY KEY ("tokenHash");

--
-- Name: SessionArchive SessionArchive_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."SessionArchive"
    ADD CONSTRAINT "SessionArchive_pkey" PRIMARY KEY (id);

--
-- Name: Session Session_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Session"
    ADD CONSTRAINT "Session_pkey" PRIMARY KEY (id);

--
-- Name: Share Share_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Share"
    ADD CONSTRAINT "Share_pkey" PRIMARY KEY ("machineId", "userId");

--
-- Name: UserRecoveryWrap UserRecoveryWrap_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."UserRecoveryWrap"
    ADD CONSTRAINT "UserRecoveryWrap_pkey" PRIMARY KEY ("userId", "deviceId");

--
-- Name: User User_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."User"
    ADD CONSTRAINT "User_pkey" PRIMARY KEY (id);

--
-- Name: WorkspaceInvite WorkspaceInvite_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."WorkspaceInvite"
    ADD CONSTRAINT "WorkspaceInvite_pkey" PRIMARY KEY (code);

--
-- Name: WorkspaceMember WorkspaceMember_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."WorkspaceMember"
    ADD CONSTRAINT "WorkspaceMember_pkey" PRIMARY KEY ("workspaceId", "userId");

--
-- Name: WorkspaceProjectMember WorkspaceProjectMember_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."WorkspaceProjectMember"
    ADD CONSTRAINT "WorkspaceProjectMember_pkey" PRIMARY KEY ("projectId", "userId");

--
-- Name: WorkspaceProject WorkspaceProject_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."WorkspaceProject"
    ADD CONSTRAINT "WorkspaceProject_pkey" PRIMARY KEY (id);

--
-- Name: Workspace Workspace_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Workspace"
    ADD CONSTRAINT "Workspace_pkey" PRIMARY KEY (id);

--
-- Name: ArchiveChunk_archiveId_confirmed_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "ArchiveChunk_archiveId_confirmed_idx" ON public."ArchiveChunk" USING btree ("archiveId", confirmed);

--
-- Name: AuthKey_tokenHash_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "AuthKey_tokenHash_key" ON public."AuthKey" USING btree ("tokenHash");

--
-- Name: AuthKey_workspaceId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "AuthKey_workspaceId_idx" ON public."AuthKey" USING btree ("workspaceId");

--
-- Name: DeviceAuthRequest_deviceCodeHash_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "DeviceAuthRequest_deviceCodeHash_key" ON public."DeviceAuthRequest" USING btree ("deviceCodeHash");

--
-- Name: DeviceAuthRequest_userCode_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "DeviceAuthRequest_userCode_idx" ON public."DeviceAuthRequest" USING btree ("userCode");

--
-- Name: DeviceAuthRequest_userCode_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "DeviceAuthRequest_userCode_key" ON public."DeviceAuthRequest" USING btree ("userCode");

--
-- Name: Device_publicKey_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "Device_publicKey_key" ON public."Device" USING btree ("publicKey");

--
-- Name: Device_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Device_userId_idx" ON public."Device" USING btree ("userId");

--
-- Name: EmailVerification_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "EmailVerification_userId_idx" ON public."EmailVerification" USING btree ("userId");

--
-- Name: KeyGrant_machineId_granteeUserId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "KeyGrant_machineId_granteeUserId_idx" ON public."KeyGrant" USING btree ("machineId", "granteeUserId");

--
-- Name: Machine_publicKey_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "Machine_publicKey_key" ON public."Machine" USING btree ("publicKey");

--
-- Name: Machine_workspaceId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Machine_workspaceId_idx" ON public."Machine" USING btree ("workspaceId");

--
-- Name: OrgRecoveryShare_adminDeviceId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "OrgRecoveryShare_adminDeviceId_idx" ON public."OrgRecoveryShare" USING btree ("adminDeviceId");

--
-- Name: OrgRecoveryShare_workspaceId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "OrgRecoveryShare_workspaceId_idx" ON public."OrgRecoveryShare" USING btree ("workspaceId");

--
-- Name: ProjectCheckout_machineId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "ProjectCheckout_machineId_idx" ON public."ProjectCheckout" USING btree ("machineId");

--
-- Name: ProjectCheckout_projectId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "ProjectCheckout_projectId_idx" ON public."ProjectCheckout" USING btree ("projectId");

--
-- Name: RecoveryShare_guardianDeviceId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "RecoveryShare_guardianDeviceId_idx" ON public."RecoveryShare" USING btree ("guardianDeviceId");

--
-- Name: RecoveryShare_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "RecoveryShare_userId_idx" ON public."RecoveryShare" USING btree ("userId");

--
-- Name: RefreshToken_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "RefreshToken_userId_idx" ON public."RefreshToken" USING btree ("userId");

--
-- Name: SessionArchive_machineId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "SessionArchive_machineId_idx" ON public."SessionArchive" USING btree ("machineId");

--
-- Name: SessionArchive_ownerUserId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "SessionArchive_ownerUserId_idx" ON public."SessionArchive" USING btree ("ownerUserId");

--
-- Name: SessionArchive_sessionId_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "SessionArchive_sessionId_key" ON public."SessionArchive" USING btree ("sessionId");

--
-- Name: SessionArchive_workspaceId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "SessionArchive_workspaceId_idx" ON public."SessionArchive" USING btree ("workspaceId");

--
-- Name: Session_checkoutId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Session_checkoutId_idx" ON public."Session" USING btree ("checkoutId");

--
-- Name: Session_machineId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Session_machineId_idx" ON public."Session" USING btree ("machineId");

--
-- Name: Session_projectId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Session_projectId_idx" ON public."Session" USING btree ("projectId");

--
-- Name: Share_machineId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Share_machineId_idx" ON public."Share" USING btree ("machineId");

--
-- Name: Share_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "Share_userId_idx" ON public."Share" USING btree ("userId");

--
-- Name: UserRecoveryWrap_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "UserRecoveryWrap_userId_idx" ON public."UserRecoveryWrap" USING btree ("userId");

--
-- Name: User_email_key; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX "User_email_key" ON public."User" USING btree (email);

--
-- Name: WorkspaceInvite_workspaceId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "WorkspaceInvite_workspaceId_idx" ON public."WorkspaceInvite" USING btree ("workspaceId");

--
-- Name: WorkspaceMember_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "WorkspaceMember_userId_idx" ON public."WorkspaceMember" USING btree ("userId");

--
-- Name: WorkspaceProjectMember_userId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "WorkspaceProjectMember_userId_idx" ON public."WorkspaceProjectMember" USING btree ("userId");

--
-- Name: WorkspaceProject_workspaceId_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX "WorkspaceProject_workspaceId_idx" ON public."WorkspaceProject" USING btree ("workspaceId");

--
-- Name: ArchiveChunk ArchiveChunk_archiveId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."ArchiveChunk"
    ADD CONSTRAINT "ArchiveChunk_archiveId_fkey" FOREIGN KEY ("archiveId") REFERENCES public."SessionArchive"(id) ON UPDATE CASCADE ON DELETE CASCADE;

--
-- Name: ArchiveKeyWrap ArchiveKeyWrap_archiveId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."ArchiveKeyWrap"
    ADD CONSTRAINT "ArchiveKeyWrap_archiveId_fkey" FOREIGN KEY ("archiveId") REFERENCES public."SessionArchive"(id) ON UPDATE CASCADE ON DELETE CASCADE;

--
-- Name: AuthKey AuthKey_createdByUserId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."AuthKey"
    ADD CONSTRAINT "AuthKey_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: AuthKey AuthKey_workspaceId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."AuthKey"
    ADD CONSTRAINT "AuthKey_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES public."Workspace"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: Device Device_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Device"
    ADD CONSTRAINT "Device_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: EmailVerification EmailVerification_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."EmailVerification"
    ADD CONSTRAINT "EmailVerification_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: Invite Invite_createdByUserId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Invite"
    ADD CONSTRAINT "Invite_createdByUserId_fkey" FOREIGN KEY ("createdByUserId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: MachineFence MachineFence_machineId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."MachineFence"
    ADD CONSTRAINT "MachineFence_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES public."Machine"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: Machine Machine_ownerUserId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Machine"
    ADD CONSTRAINT "Machine_ownerUserId_fkey" FOREIGN KEY ("ownerUserId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: Machine Machine_workspaceId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Machine"
    ADD CONSTRAINT "Machine_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES public."Workspace"(id) ON UPDATE CASCADE ON DELETE SET NULL;

--
-- Name: ProjectCheckout ProjectCheckout_machineId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."ProjectCheckout"
    ADD CONSTRAINT "ProjectCheckout_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES public."Machine"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: ProjectCheckout ProjectCheckout_projectId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."ProjectCheckout"
    ADD CONSTRAINT "ProjectCheckout_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public."WorkspaceProject"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: RefreshToken RefreshToken_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."RefreshToken"
    ADD CONSTRAINT "RefreshToken_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: SessionArchive SessionArchive_workspaceId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."SessionArchive"
    ADD CONSTRAINT "SessionArchive_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES public."Workspace"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: Session Session_checkoutId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Session"
    ADD CONSTRAINT "Session_checkoutId_fkey" FOREIGN KEY ("checkoutId") REFERENCES public."ProjectCheckout"(id) ON UPDATE CASCADE ON DELETE SET NULL;

--
-- Name: Session Session_machineId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Session"
    ADD CONSTRAINT "Session_machineId_fkey" FOREIGN KEY ("machineId") REFERENCES public."Machine"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: Session Session_projectId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."Session"
    ADD CONSTRAINT "Session_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public."WorkspaceProject"(id) ON UPDATE CASCADE ON DELETE SET NULL;

--
-- Name: UserRecoveryWrap UserRecoveryWrap_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."UserRecoveryWrap"
    ADD CONSTRAINT "UserRecoveryWrap_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: WorkspaceInvite WorkspaceInvite_workspaceId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."WorkspaceInvite"
    ADD CONSTRAINT "WorkspaceInvite_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES public."Workspace"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: WorkspaceMember WorkspaceMember_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."WorkspaceMember"
    ADD CONSTRAINT "WorkspaceMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: WorkspaceMember WorkspaceMember_workspaceId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."WorkspaceMember"
    ADD CONSTRAINT "WorkspaceMember_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES public."Workspace"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: WorkspaceProjectMember WorkspaceProjectMember_projectId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."WorkspaceProjectMember"
    ADD CONSTRAINT "WorkspaceProjectMember_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES public."WorkspaceProject"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: WorkspaceProjectMember WorkspaceProjectMember_userId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."WorkspaceProjectMember"
    ADD CONSTRAINT "WorkspaceProjectMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES public."User"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- Name: WorkspaceProject WorkspaceProject_workspaceId_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public."WorkspaceProject"
    ADD CONSTRAINT "WorkspaceProject_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES public."Workspace"(id) ON UPDATE CASCADE ON DELETE RESTRICT;

--
-- PostgreSQL database dump complete
--
