-- Frozen schema from render-bots main c87e9f3 (tenant version 18).
--
-- PostgreSQL database dump
--


-- Dumped from database version 15.15 (Homebrew)
-- Dumped by pg_dump version 15.15 (Homebrew)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: __TENANT_SCHEMA__; Type: SCHEMA; Schema: -; Owner: -
--

CREATE SCHEMA __TENANT_SCHEMA__;


--
-- Name: fence_deleted_multiplayer_bot(); Type: FUNCTION; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE FUNCTION __TENANT_SCHEMA__.fence_deleted_multiplayer_bot() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    BEGIN
      IF (NEW.json->>'deletedAt' IS NOT NULL OR NEW.json->>'deletingAt' IS NOT NULL)
        AND OLD.json->>'deletedAt' IS NULL AND OLD.json->>'deletingAt' IS NULL THEN
        PERFORM pg_advisory_xact_lock(hashtextextended('multiplayer-bot:'||NEW.id,0));
        UPDATE "__TENANT_SCHEMA__".multiplayer_outgoing SET outgoing='off',revision=revision+1
          WHERE bot_id=NEW.id AND workspace_id=NEW.workspace_id;
        UPDATE "__TENANT_SCHEMA__".multiplayer_publications SET revision=revision+1,
          json=json||'{"visibility":"private","incoming":false,"outgoing":"off"}'::jsonb
          WHERE bot_id=NEW.id AND workspace_id=NEW.workspace_id;
      END IF;
      RETURN NEW;
    END $$;


--
-- Name: onboard_render_okta(text, text); Type: FUNCTION; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE FUNCTION __TENANT_SCHEMA__.onboard_render_okta(p_subject text, p_name text) RETURNS TABLE("userId" text, "workspaceId" text, "authorizationVersion" integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
    DECLARE found_user text; new_workspace text;
    BEGIN
      IF p_subject IS NULL OR length(btrim(p_subject))=0 OR length(p_subject)>512
        OR p_name IS NULL OR length(btrim(p_name))=0 OR length(p_name)>100 THEN
        RAISE EXCEPTION 'Invalid identity' USING ERRCODE='22023';
      END IF;
      PERFORM pg_advisory_xact_lock(hashtextextended('identity:https://proxy-issuer.example:'||p_subject,0));
      SELECT i.user_id INTO found_user FROM "__TENANT_SCHEMA__".tenant_identities i
        WHERE i.issuer='https://proxy-issuer.example' AND i.subject=p_subject;
      IF found_user IS NULL THEN
        found_user:='usr_'||gen_random_uuid()::text;
        new_workspace:='ws_'||gen_random_uuid()::text;
        INSERT INTO "__TENANT_SCHEMA__".tenant_users(id,display_name) VALUES(found_user,p_name);
        INSERT INTO "__TENANT_SCHEMA__".tenant_identities(issuer,subject,user_id)
          VALUES('https://proxy-issuer.example',p_subject,found_user);
        INSERT INTO "__TENANT_SCHEMA__".tenant_workspaces(id,owner_user_id) VALUES(new_workspace,found_user);
        INSERT INTO "__TENANT_SCHEMA__".tenant_memberships(user_id,workspace_id) VALUES(found_user,new_workspace);
        INSERT INTO "__TENANT_SCHEMA__".tenant_company_memberships(user_id,workspace_id,company_id)
          VALUES(found_user,new_workspace,'fixture');
      END IF;
      RETURN QUERY SELECT m.user_id,m.workspace_id,m.authorization_version::integer
        FROM "__TENANT_SCHEMA__".tenant_memberships m
        JOIN "__TENANT_SCHEMA__".tenant_users u ON u.id=m.user_id
        JOIN "__TENANT_SCHEMA__".tenant_workspaces w ON w.id=m.workspace_id
        WHERE m.user_id=found_user AND m.active AND u.active AND w.active;
      IF NOT FOUND THEN RAISE EXCEPTION 'Bot Hub access denied' USING ERRCODE='42501'; END IF;
    END $$;


--
-- Name: resolve_slack_account(text, text); Type: FUNCTION; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE FUNCTION __TENANT_SCHEMA__.resolve_slack_account(team text, slack_user text) RETURNS TABLE("userId" text, "workspaceId" text, "authorizationVersion" integer)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO '__TENANT_SCHEMA__', 'pg_catalog'
    AS $$
      SELECT a.user_id,a.workspace_id,a.authorization_version FROM slack_accounts a
      JOIN tenant_memberships m ON m.user_id=a.user_id AND m.workspace_id=a.workspace_id
      JOIN tenant_users u ON u.id=m.user_id JOIN tenant_workspaces w ON w.id=m.workspace_id
      WHERE a.team_id=team AND a.slack_user_id=slack_user AND m.active AND u.active AND w.active
        AND m.authorization_version=a.authorization_version
    $$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: artifacts; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.artifacts (
    seq bigint NOT NULL,
    id text NOT NULL,
    created_at bigint NOT NULL,
    json jsonb NOT NULL,
    content bytea NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    bot_id text GENERATED ALWAYS AS ((json ->> 'botId'::text)) STORED,
    task_id text GENERATED ALWAYS AS ((json ->> 'taskId'::text)) STORED,
    CONSTRAINT artifacts_check CHECK (((json ->> 'id'::text) = id)),
    CONSTRAINT artifacts_check1 CHECK ((NOT ((json ->> 'id'::text) IS DISTINCT FROM id)))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.artifacts FORCE ROW LEVEL SECURITY;


--
-- Name: artifacts_seq_seq; Type: SEQUENCE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE SEQUENCE __TENANT_SCHEMA__.artifacts_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: artifacts_seq_seq; Type: SEQUENCE OWNED BY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER SEQUENCE __TENANT_SCHEMA__.artifacts_seq_seq OWNED BY __TENANT_SCHEMA__.artifacts.seq;


--
-- Name: bot_action_requests; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bot_action_requests (
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT bot_action_requests_check CHECK ((((json ->> 'id'::text) = id) AND ((json ->> 'botId'::text) = bot_id)))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_action_requests FORCE ROW LEVEL SECURITY;


--
-- Name: bot_action_rules; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bot_action_rules (
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_action_rules FORCE ROW LEVEL SECURITY;


--
-- Name: bot_connection_grants; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bot_connection_grants (
    connection_id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_connection_grants FORCE ROW LEVEL SECURITY;


--
-- Name: bot_connection_requests; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bot_connection_requests (
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT bot_connection_requests_check CHECK ((((json ->> 'id'::text) = id) AND ((json ->> 'botId'::text) = bot_id)))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_connection_requests FORCE ROW LEVEL SECURITY;


--
-- Name: bot_credential_operations; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bot_credential_operations (
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_credential_operations FORCE ROW LEVEL SECURITY;


--
-- Name: bot_event_deliveries; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bot_event_deliveries (
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_event_deliveries FORCE ROW LEVEL SECURITY;


--
-- Name: bot_event_triggers; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bot_event_triggers (
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT bot_event_triggers_check CHECK ((((json ->> 'id'::text) = id) AND ((json ->> 'botId'::text) = bot_id)))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_event_triggers FORCE ROW LEVEL SECURITY;


--
-- Name: bot_files; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bot_files (
    bot_id text NOT NULL,
    path text NOT NULL,
    json jsonb NOT NULL,
    content bytea NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_files FORCE ROW LEVEL SECURITY;


--
-- Name: bot_notes; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bot_notes (
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    source_task_id text GENERATED ALWAYS AS ((json ->> 'sourceTaskId'::text)) STORED,
    CONSTRAINT bot_notes_check CHECK (((NOT ((json ->> 'id'::text) IS DISTINCT FROM id)) AND (NOT ((json ->> 'botId'::text) IS DISTINCT FROM bot_id))))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_notes FORCE ROW LEVEL SECURITY;


--
-- Name: bot_sandbox_bindings; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bot_sandbox_bindings (
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    group_id text GENERATED ALWAYS AS ((json ->> 'groupId'::text)) STORED,
    CONSTRAINT bot_sandbox_bindings_check CHECK ((NOT ((json ->> 'botId'::text) IS DISTINCT FROM bot_id)))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_sandbox_bindings FORCE ROW LEVEL SECURITY;


--
-- Name: bot_secret_requests; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bot_secret_requests (
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT bot_secret_requests_check CHECK ((((json ->> 'id'::text) = id) AND ((json ->> 'botId'::text) = bot_id)))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_secret_requests FORCE ROW LEVEL SECURITY;


--
-- Name: bot_skills; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bot_skills (
    bot_id text NOT NULL,
    name text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_skills FORCE ROW LEVEL SECURITY;


--
-- Name: bot_vault_secrets; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bot_vault_secrets (
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    ciphertext text NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT bot_vault_secrets_check CHECK ((((json ->> 'id'::text) = id) AND ((json ->> 'botId'::text) = bot_id))),
    CONSTRAINT bot_vault_secrets_ciphertext_check CHECK ((ciphertext ~~ 'vault:v%'::text))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_vault_secrets FORCE ROW LEVEL SECURITY;


--
-- Name: bots; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.bots (
    seq bigint NOT NULL,
    id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT bots_check CHECK (((json ->> 'id'::text) = id)),
    CONSTRAINT bots_check1 CHECK ((NOT ((json ->> 'id'::text) IS DISTINCT FROM id)))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.bots FORCE ROW LEVEL SECURITY;


--
-- Name: bots_seq_seq; Type: SEQUENCE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE SEQUENCE __TENANT_SCHEMA__.bots_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: bots_seq_seq; Type: SEQUENCE OWNED BY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER SEQUENCE __TENANT_SCHEMA__.bots_seq_seq OWNED BY __TENANT_SCHEMA__.bots.seq;


--
-- Name: chats; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.chats (
    seq bigint NOT NULL,
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    task_id text GENERATED ALWAYS AS ((json ->> 'taskId'::text)) STORED,
    child_task_id text GENERATED ALWAYS AS ((json ->> 'childTaskId'::text)) STORED,
    from_bot_id text GENERATED ALWAYS AS ((json ->> 'fromBotId'::text)) STORED,
    to_bot_id text GENERATED ALWAYS AS ((json ->> 'toBotId'::text)) STORED
);

ALTER TABLE ONLY __TENANT_SCHEMA__.chats FORCE ROW LEVEL SECURITY;


--
-- Name: chats_seq_seq; Type: SEQUENCE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE SEQUENCE __TENANT_SCHEMA__.chats_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: chats_seq_seq; Type: SEQUENCE OWNED BY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER SEQUENCE __TENANT_SCHEMA__.chats_seq_seq OWNED BY __TENANT_SCHEMA__.chats.seq;


--
-- Name: connection_oauth_credentials; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.connection_oauth_credentials (
    connection_id text NOT NULL,
    version text NOT NULL,
    ciphertext text NOT NULL,
    refreshing boolean DEFAULT false NOT NULL,
    expires_at bigint NOT NULL,
    refresh_expires_at bigint,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT connection_oauth_credentials_ciphertext_check CHECK ((ciphertext ~~ 'vault:v%'::text))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.connection_oauth_credentials FORCE ROW LEVEL SECURITY;


--
-- Name: connections; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.connections (
    id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.connections FORCE ROW LEVEL SECURITY;


--
-- Name: connector_operations; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.connector_operations (
    task_id text NOT NULL,
    call_id text NOT NULL,
    connection_id text NOT NULL,
    input_hash text NOT NULL,
    state text NOT NULL,
    result jsonb,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT connector_operations_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'completed'::text, 'unknown'::text])))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.connector_operations FORCE ROW LEVEL SECURITY;


--
-- Name: desktops; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.desktops (
    seq bigint NOT NULL,
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT desktops_check CHECK ((((json ->> 'id'::text) = id) AND ((json ->> 'botId'::text) = bot_id))),
    CONSTRAINT desktops_check1 CHECK ((NOT ((json ->> 'id'::text) IS DISTINCT FROM id)))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.desktops FORCE ROW LEVEL SECURITY;


--
-- Name: desktops_seq_seq; Type: SEQUENCE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE SEQUENCE __TENANT_SCHEMA__.desktops_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: desktops_seq_seq; Type: SEQUENCE OWNED BY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER SEQUENCE __TENANT_SCHEMA__.desktops_seq_seq OWNED BY __TENANT_SCHEMA__.desktops.seq;


--
-- Name: events; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.events (
    seq bigint NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.events FORCE ROW LEVEL SECURITY;


--
-- Name: events_seq_seq; Type: SEQUENCE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE SEQUENCE __TENANT_SCHEMA__.events_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: events_seq_seq; Type: SEQUENCE OWNED BY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER SEQUENCE __TENANT_SCHEMA__.events_seq_seq OWNED BY __TENANT_SCHEMA__.events.seq;


--
-- Name: migrations; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.migrations (
    id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.migrations FORCE ROW LEVEL SECURITY;


--
-- Name: multiplayer_invitations; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.multiplayer_invitations (
    id text NOT NULL,
    workspace_id text NOT NULL,
    bot_id text NOT NULL,
    user_id text NOT NULL,
    user_workspace_id text NOT NULL,
    status text NOT NULL,
    created_at bigint NOT NULL,
    expires_at bigint NOT NULL,
    request_id text NOT NULL,
    json jsonb NOT NULL,
    CONSTRAINT multiplayer_invitations_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'declined'::text, 'revoked'::text, 'expired'::text])))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_invitations FORCE ROW LEVEL SECURITY;


--
-- Name: multiplayer_members; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.multiplayer_members (
    bot_id text NOT NULL,
    workspace_id text NOT NULL,
    user_id text NOT NULL,
    user_workspace_id text NOT NULL,
    access text NOT NULL,
    active boolean DEFAULT true NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    joined_at bigint NOT NULL,
    CONSTRAINT multiplayer_members_access_check CHECK ((access = ANY (ARRAY['chat'::text, 'request'::text])))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_members FORCE ROW LEVEL SECURITY;


--
-- Name: multiplayer_messages; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.multiplayer_messages (
    id text NOT NULL,
    workspace_id text NOT NULL,
    thread_id text NOT NULL,
    author_user_id text NOT NULL,
    request_id text NOT NULL,
    task_id text,
    created_at bigint NOT NULL,
    json jsonb NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_messages FORCE ROW LEVEL SECURITY;


--
-- Name: multiplayer_outgoing; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.multiplayer_outgoing (
    bot_id text NOT NULL,
    workspace_id text NOT NULL,
    company_id text NOT NULL,
    revision integer NOT NULL,
    outgoing text NOT NULL,
    allowed_bot_ids text[] DEFAULT '{}'::text[] NOT NULL,
    CONSTRAINT multiplayer_outgoing_outgoing_check CHECK ((outgoing = ANY (ARRAY['off'::text, 'own'::text, 'selected'::text, 'company'::text]))),
    CONSTRAINT multiplayer_outgoing_revision_check CHECK ((revision > 0))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_outgoing FORCE ROW LEVEL SECURITY;


--
-- Name: multiplayer_publications; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.multiplayer_publications (
    bot_id text NOT NULL,
    workspace_id text NOT NULL,
    company_id text NOT NULL,
    revision integer NOT NULL,
    json jsonb NOT NULL,
    visibility text GENERATED ALWAYS AS ((json ->> 'visibility'::text)) STORED,
    CONSTRAINT multiplayer_publications_revision_check CHECK ((revision > 0)),
    CONSTRAINT multiplayer_publications_visibility_check CHECK (((visibility IS NOT NULL) AND (visibility = ANY (ARRAY['private'::text, 'invited'::text, 'company'::text]))))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_publications FORCE ROW LEVEL SECURITY;


--
-- Name: multiplayer_receipts; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.multiplayer_receipts (
    id text NOT NULL,
    workspace_id text NOT NULL,
    json jsonb NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_receipts FORCE ROW LEVEL SECURITY;


--
-- Name: multiplayer_threads; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.multiplayer_threads (
    id text NOT NULL,
    workspace_id text NOT NULL,
    bot_id text NOT NULL,
    requester_user_id text NOT NULL,
    requester_workspace_id text NOT NULL,
    participant_workspace_ids text[] DEFAULT '{}'::text[] NOT NULL,
    execution_bot_id text,
    status text NOT NULL,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    expires_at bigint NOT NULL,
    request_id text NOT NULL,
    json jsonb NOT NULL,
    CONSTRAINT multiplayer_threads_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'pending'::text, 'open'::text, 'declined'::text, 'closed'::text, 'revoked'::text, 'expired'::text])))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_threads FORCE ROW LEVEL SECURITY;


--
-- Name: note_requests; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.note_requests (
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.note_requests FORCE ROW LEVEL SECURITY;


--
-- Name: notification_installations; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.notification_installations (
    id text NOT NULL,
    user_id text NOT NULL,
    session_id text NOT NULL,
    generation text NOT NULL,
    expires_at bigint NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.notification_installations FORCE ROW LEVEL SECURITY;


--
-- Name: notification_outbox; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.notification_outbox (
    id text NOT NULL,
    installation_id text NOT NULL,
    generation text NOT NULL,
    bot_id text NOT NULL,
    kind text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at bigint NOT NULL,
    updated_at bigint NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT notification_outbox_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'sent'::text, 'unknown'::text, 'rejected'::text, 'suppressed'::text])))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.notification_outbox FORCE ROW LEVEL SECURITY;


--
-- Name: notification_presence; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.notification_presence (
    installation_id text NOT NULL,
    source_id text NOT NULL,
    bot_id text NOT NULL,
    expires_at bigint NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.notification_presence FORCE ROW LEVEL SECURITY;


--
-- Name: plugin_installations; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.plugin_installations (
    id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.plugin_installations FORCE ROW LEVEL SECURITY;


--
-- Name: receipts; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.receipts (
    task_id text NOT NULL,
    call_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.receipts FORCE ROW LEVEL SECURITY;


--
-- Name: recovery_payloads; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.recovery_payloads (
    id uuid NOT NULL,
    task_id text NOT NULL,
    identity jsonb NOT NULL,
    token_hash text NOT NULL,
    digest text NOT NULL,
    payload_bytes integer NOT NULL,
    payload_phase text NOT NULL,
    payload text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    ready_at timestamp with time zone,
    applied_at timestamp with time zone,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT recovery_payloads_check CHECK (((payload IS NULL) OR (octet_length(payload) = payload_bytes))),
    CONSTRAINT recovery_payloads_digest_check CHECK ((digest ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT recovery_payloads_payload_bytes_check CHECK (((payload_bytes >= 1) AND (payload_bytes <= 16000000))),
    CONSTRAINT recovery_payloads_payload_phase_check CHECK ((payload_phase = ANY (ARRAY['begin'::text, 'complete'::text, 'checkpoint'::text]))),
    CONSTRAINT recovery_payloads_token_hash_check CHECK ((token_hash ~ '^[a-f0-9]{64}$'::text))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.recovery_payloads FORCE ROW LEVEL SECURITY;


--
-- Name: reminder_requests; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.reminder_requests (
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.reminder_requests FORCE ROW LEVEL SECURITY;


--
-- Name: reminders; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.reminders (
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    due_at timestamp with time zone NOT NULL,
    status text NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT reminders_check CHECK (((NOT ((json ->> 'id'::text) IS DISTINCT FROM id)) AND (NOT ((json ->> 'botId'::text) IS DISTINCT FROM bot_id)) AND (NOT ((json ->> 'status'::text) IS DISTINCT FROM status)))),
    CONSTRAINT reminders_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'delivered'::text, 'cancelled'::text])))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.reminders FORCE ROW LEVEL SECURITY;


--
-- Name: requests; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.requests (
    id text NOT NULL,
    task_id text NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.requests FORCE ROW LEVEL SECURITY;


--
-- Name: result_outbox; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.result_outbox (
    id uuid NOT NULL,
    task_id text NOT NULL,
    identity jsonb NOT NULL,
    token_hash text NOT NULL,
    payload text,
    digest text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    ready_at timestamp with time zone,
    delivered_at timestamp with time zone,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT result_outbox_check CHECK (((payload IS NULL) = (digest IS NULL))),
    CONSTRAINT result_outbox_digest_check CHECK ((digest ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT result_outbox_payload_check CHECK (((payload IS NULL) OR (octet_length(payload) <= 36000000))),
    CONSTRAINT result_outbox_token_hash_check CHECK ((token_hash ~ '^[a-f0-9]{64}$'::text))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.result_outbox FORCE ROW LEVEL SECURITY;


--
-- Name: routine_occurrences; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.routine_occurrences (
    id text NOT NULL,
    routine_id text NOT NULL,
    schedule_version integer NOT NULL,
    kind text NOT NULL,
    scheduled_at timestamp with time zone NOT NULL,
    local_time text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    task_id text GENERATED ALWAYS AS ((json ->> 'taskId'::text)) STORED,
    CONSTRAINT routine_occurrences_check CHECK (((NOT ((json ->> 'id'::text) IS DISTINCT FROM id)) AND (NOT ((json ->> 'routineId'::text) IS DISTINCT FROM routine_id)))),
    CONSTRAINT routine_occurrences_kind_check CHECK ((kind = ANY (ARRAY['scheduled'::text, 'manual'::text, 'event'::text]))),
    CONSTRAINT routine_occurrences_schedule_version_check CHECK ((schedule_version > 0))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.routine_occurrences FORCE ROW LEVEL SECURITY;


--
-- Name: routine_requests; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.routine_requests (
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.routine_requests FORCE ROW LEVEL SECURITY;


--
-- Name: routines; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.routines (
    id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT routines_check CHECK (((NOT ((json ->> 'id'::text) IS DISTINCT FROM id)) AND (NOT ((json ->> 'botId'::text) IS DISTINCT FROM bot_id))))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.routines FORCE ROW LEVEL SECURITY;


--
-- Name: runtime_ownership; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.runtime_ownership (
    id boolean DEFAULT true NOT NULL,
    generation bigint DEFAULT 0 NOT NULL,
    owner_id uuid,
    transfer_id uuid,
    target_id uuid,
    digest text,
    transfer_expires_at timestamp with time zone,
    CONSTRAINT runtime_ownership_digest_check CHECK (((digest IS NULL) OR (digest ~ '^[a-f0-9]{64}$'::text))),
    CONSTRAINT runtime_ownership_id_check CHECK (id)
);


--
-- Name: skill_operations; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.skill_operations (
    task_id text NOT NULL,
    call_id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.skill_operations FORCE ROW LEVEL SECURITY;


--
-- Name: slack_accounts; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.slack_accounts (
    workspace_id text NOT NULL,
    user_id text NOT NULL,
    authorization_version integer NOT NULL,
    team_id text NOT NULL,
    slack_user_id text NOT NULL,
    link_id text NOT NULL,
    linked_at bigint NOT NULL,
    preferences jsonb NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_accounts FORCE ROW LEVEL SECURITY;


--
-- Name: slack_conversations; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.slack_conversations (
    id text NOT NULL,
    workspace_id text NOT NULL,
    thread_id text NOT NULL,
    bot_id text NOT NULL,
    json jsonb NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_conversations FORCE ROW LEVEL SECURITY;


--
-- Name: slack_inbox; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.slack_inbox (
    id text NOT NULL,
    workspace_id text NOT NULL,
    digest text NOT NULL,
    status text NOT NULL,
    created_at bigint NOT NULL,
    json jsonb NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_inbox FORCE ROW LEVEL SECURITY;


--
-- Name: slack_link_codes; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.slack_link_codes (
    workspace_id text NOT NULL,
    user_id text NOT NULL,
    authorization_version integer NOT NULL,
    digest text NOT NULL,
    expires_at bigint NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_link_codes FORCE ROW LEVEL SECURITY;


--
-- Name: slack_outbox; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.slack_outbox (
    id text NOT NULL,
    workspace_id text NOT NULL,
    status text NOT NULL,
    created_at bigint NOT NULL,
    json jsonb NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_outbox FORCE ROW LEVEL SECURITY;


--
-- Name: tasks; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.tasks (
    seq bigint NOT NULL,
    id text NOT NULL,
    bot_id text NOT NULL,
    created_at bigint NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    parent_id text GENERATED ALWAYS AS ((json ->> 'parentId'::text)) STORED,
    root_id text GENERATED ALWAYS AS ((json ->> 'rootId'::text)) STORED,
    authorization_workspace_id text GENERATED ALWAYS AS (((json -> 'authorization'::text) ->> 'workspaceId'::text)) STORED,
    authorization_user_id text GENERATED ALWAYS AS (((json -> 'authorization'::text) ->> 'userId'::text)) STORED,
    CONSTRAINT tasks_check CHECK ((((json ->> 'id'::text) = id) AND ((json ->> 'botId'::text) = bot_id))),
    CONSTRAINT tasks_check1 CHECK ((((json -> 'authorization'::text) IS NULL) OR ((authorization_workspace_id IS NOT NULL) AND (authorization_user_id IS NOT NULL) AND (authorization_workspace_id = workspace_id)))),
    CONSTRAINT tasks_check2 CHECK ((NOT ((json ->> 'id'::text) IS DISTINCT FROM id)))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.tasks FORCE ROW LEVEL SECURITY;


--
-- Name: tasks_seq_seq; Type: SEQUENCE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE SEQUENCE __TENANT_SCHEMA__.tasks_seq_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: tasks_seq_seq; Type: SEQUENCE OWNED BY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER SEQUENCE __TENANT_SCHEMA__.tasks_seq_seq OWNED BY __TENANT_SCHEMA__.tasks.seq;


--
-- Name: tenant_companies; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.tenant_companies (
    id text NOT NULL,
    name text NOT NULL,
    active boolean DEFAULT true NOT NULL
);


--
-- Name: tenant_company_memberships; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.tenant_company_memberships (
    user_id text NOT NULL,
    workspace_id text NOT NULL,
    company_id text NOT NULL,
    active boolean DEFAULT true NOT NULL
);


--
-- Name: tenant_identities; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.tenant_identities (
    issuer text NOT NULL,
    subject text NOT NULL,
    user_id text NOT NULL
);


--
-- Name: tenant_memberships; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.tenant_memberships (
    user_id text NOT NULL,
    workspace_id text NOT NULL,
    authorization_version bigint DEFAULT 1 NOT NULL,
    active boolean DEFAULT true NOT NULL,
    CONSTRAINT tenant_memberships_authorization_version_check CHECK ((authorization_version > 0))
);


--
-- Name: tenant_schema; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.tenant_schema (
    id integer NOT NULL,
    version integer NOT NULL,
    runtime_role text NOT NULL,
    CONSTRAINT tenant_schema_id_check CHECK ((id = 1))
);


--
-- Name: tenant_users; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.tenant_users (
    id text NOT NULL,
    display_name text NOT NULL,
    active boolean DEFAULT true NOT NULL
);


--
-- Name: tenant_workspaces; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.tenant_workspaces (
    id text NOT NULL,
    owner_user_id text NOT NULL,
    active boolean DEFAULT true NOT NULL
);


--
-- Name: workspace_catalog; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.workspace_catalog (
    id text NOT NULL,
    revision integer NOT NULL,
    kind text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT workspace_catalog_check CHECK ((((json ->> 'id'::text) = id) AND (((json ->> 'revision'::text))::integer = revision) AND ((json ->> 'kind'::text) = kind))),
    CONSTRAINT workspace_catalog_kind_check CHECK ((kind = ANY (ARRAY['template'::text, 'skill'::text]))),
    CONSTRAINT workspace_catalog_revision_check CHECK ((revision > 0))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.workspace_catalog FORCE ROW LEVEL SECURITY;


--
-- Name: workspace_model_settings; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.workspace_model_settings (
    id text NOT NULL,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL,
    CONSTRAINT workspace_model_settings_id_check CHECK ((id = 'default'::text))
);

ALTER TABLE ONLY __TENANT_SCHEMA__.workspace_model_settings FORCE ROW LEVEL SECURITY;


--
-- Name: workspace_operations; Type: TABLE; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TABLE __TENANT_SCHEMA__.workspace_operations (
    id text NOT NULL,
    bot_id text,
    json jsonb NOT NULL,
    workspace_id text DEFAULT NULLIF(current_setting('app.workspace_id'::text, true), ''::text) NOT NULL
);

ALTER TABLE ONLY __TENANT_SCHEMA__.workspace_operations FORCE ROW LEVEL SECURITY;


--
-- Name: artifacts seq; Type: DEFAULT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.artifacts ALTER COLUMN seq SET DEFAULT nextval('__TENANT_SCHEMA__.artifacts_seq_seq'::regclass);


--
-- Name: bots seq; Type: DEFAULT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bots ALTER COLUMN seq SET DEFAULT nextval('__TENANT_SCHEMA__.bots_seq_seq'::regclass);


--
-- Name: chats seq; Type: DEFAULT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.chats ALTER COLUMN seq SET DEFAULT nextval('__TENANT_SCHEMA__.chats_seq_seq'::regclass);


--
-- Name: desktops seq; Type: DEFAULT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.desktops ALTER COLUMN seq SET DEFAULT nextval('__TENANT_SCHEMA__.desktops_seq_seq'::regclass);


--
-- Name: events seq; Type: DEFAULT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.events ALTER COLUMN seq SET DEFAULT nextval('__TENANT_SCHEMA__.events_seq_seq'::regclass);


--
-- Name: tasks seq; Type: DEFAULT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tasks ALTER COLUMN seq SET DEFAULT nextval('__TENANT_SCHEMA__.tasks_seq_seq'::regclass);


--
-- Name: artifacts artifacts_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.artifacts
    ADD CONSTRAINT artifacts_pkey PRIMARY KEY (id);


--
-- Name: artifacts artifacts_seq_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.artifacts
    ADD CONSTRAINT artifacts_seq_key UNIQUE (seq);


--
-- Name: bot_action_requests bot_action_requests_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_action_requests
    ADD CONSTRAINT bot_action_requests_pkey PRIMARY KEY (id);


--
-- Name: bot_action_rules bot_action_rules_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_action_rules
    ADD CONSTRAINT bot_action_rules_pkey PRIMARY KEY (workspace_id, bot_id);


--
-- Name: bot_connection_grants bot_connection_grants_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_connection_grants
    ADD CONSTRAINT bot_connection_grants_pkey PRIMARY KEY (connection_id, bot_id);


--
-- Name: bot_connection_requests bot_connection_requests_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_connection_requests
    ADD CONSTRAINT bot_connection_requests_pkey PRIMARY KEY (id);


--
-- Name: bot_credential_operations bot_credential_operations_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_credential_operations
    ADD CONSTRAINT bot_credential_operations_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: bot_event_deliveries bot_event_deliveries_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_event_deliveries
    ADD CONSTRAINT bot_event_deliveries_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: bot_event_triggers bot_event_triggers_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_event_triggers
    ADD CONSTRAINT bot_event_triggers_pkey PRIMARY KEY (id);


--
-- Name: bot_files bot_files_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_files
    ADD CONSTRAINT bot_files_pkey PRIMARY KEY (bot_id, path);


--
-- Name: bot_notes bot_notes_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_notes
    ADD CONSTRAINT bot_notes_pkey PRIMARY KEY (id);


--
-- Name: bot_sandbox_bindings bot_sandbox_bindings_group_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_sandbox_bindings
    ADD CONSTRAINT bot_sandbox_bindings_group_id_key UNIQUE (group_id);


--
-- Name: bot_sandbox_bindings bot_sandbox_bindings_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_sandbox_bindings
    ADD CONSTRAINT bot_sandbox_bindings_pkey PRIMARY KEY (workspace_id, bot_id);


--
-- Name: bot_secret_requests bot_secret_requests_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_secret_requests
    ADD CONSTRAINT bot_secret_requests_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: bot_skills bot_skills_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_skills
    ADD CONSTRAINT bot_skills_pkey PRIMARY KEY (bot_id, name);


--
-- Name: bot_vault_secrets bot_vault_secrets_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_vault_secrets
    ADD CONSTRAINT bot_vault_secrets_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: bots bots_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bots
    ADD CONSTRAINT bots_pkey PRIMARY KEY (id);


--
-- Name: bots bots_seq_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bots
    ADD CONSTRAINT bots_seq_key UNIQUE (seq);


--
-- Name: bots bots_workspace_id_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bots
    ADD CONSTRAINT bots_workspace_id_id_key UNIQUE (workspace_id, id);


--
-- Name: chats chats_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.chats
    ADD CONSTRAINT chats_id_key UNIQUE (id);


--
-- Name: chats chats_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.chats
    ADD CONSTRAINT chats_pkey PRIMARY KEY (seq);


--
-- Name: connection_oauth_credentials connection_oauth_credentials_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.connection_oauth_credentials
    ADD CONSTRAINT connection_oauth_credentials_pkey PRIMARY KEY (connection_id);


--
-- Name: connections connections_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.connections
    ADD CONSTRAINT connections_pkey PRIMARY KEY (id);


--
-- Name: connections connections_workspace_id_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.connections
    ADD CONSTRAINT connections_workspace_id_id_key UNIQUE (workspace_id, id);


--
-- Name: connector_operations connector_operations_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.connector_operations
    ADD CONSTRAINT connector_operations_pkey PRIMARY KEY (task_id, call_id);


--
-- Name: desktops desktops_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.desktops
    ADD CONSTRAINT desktops_pkey PRIMARY KEY (id);


--
-- Name: desktops desktops_seq_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.desktops
    ADD CONSTRAINT desktops_seq_key UNIQUE (seq);


--
-- Name: events events_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.events
    ADD CONSTRAINT events_pkey PRIMARY KEY (seq);


--
-- Name: migrations migrations_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.migrations
    ADD CONSTRAINT migrations_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: multiplayer_invitations multiplayer_invitations_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_invitations
    ADD CONSTRAINT multiplayer_invitations_pkey PRIMARY KEY (id);


--
-- Name: multiplayer_invitations multiplayer_invitations_workspace_id_request_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_invitations
    ADD CONSTRAINT multiplayer_invitations_workspace_id_request_id_key UNIQUE (workspace_id, request_id);


--
-- Name: multiplayer_members multiplayer_members_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_members
    ADD CONSTRAINT multiplayer_members_pkey PRIMARY KEY (bot_id, user_id);


--
-- Name: multiplayer_messages multiplayer_messages_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_messages
    ADD CONSTRAINT multiplayer_messages_pkey PRIMARY KEY (id);


--
-- Name: multiplayer_messages multiplayer_messages_thread_id_author_user_id_request_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_messages
    ADD CONSTRAINT multiplayer_messages_thread_id_author_user_id_request_id_key UNIQUE (thread_id, author_user_id, request_id);


--
-- Name: multiplayer_outgoing multiplayer_outgoing_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_outgoing
    ADD CONSTRAINT multiplayer_outgoing_pkey PRIMARY KEY (bot_id);


--
-- Name: multiplayer_publications multiplayer_publications_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_publications
    ADD CONSTRAINT multiplayer_publications_pkey PRIMARY KEY (bot_id);


--
-- Name: multiplayer_publications multiplayer_publications_workspace_id_bot_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_publications
    ADD CONSTRAINT multiplayer_publications_workspace_id_bot_id_key UNIQUE (workspace_id, bot_id);


--
-- Name: multiplayer_receipts multiplayer_receipts_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_receipts
    ADD CONSTRAINT multiplayer_receipts_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: multiplayer_threads multiplayer_threads_bot_id_requester_user_id_request_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_threads
    ADD CONSTRAINT multiplayer_threads_bot_id_requester_user_id_request_id_key UNIQUE (bot_id, requester_user_id, request_id);


--
-- Name: multiplayer_threads multiplayer_threads_execution_bot_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_threads
    ADD CONSTRAINT multiplayer_threads_execution_bot_id_key UNIQUE (execution_bot_id);


--
-- Name: multiplayer_threads multiplayer_threads_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_threads
    ADD CONSTRAINT multiplayer_threads_pkey PRIMARY KEY (id);


--
-- Name: multiplayer_threads multiplayer_threads_workspace_id_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_threads
    ADD CONSTRAINT multiplayer_threads_workspace_id_id_key UNIQUE (workspace_id, id);


--
-- Name: note_requests note_requests_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.note_requests
    ADD CONSTRAINT note_requests_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: notification_installations notification_installations_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.notification_installations
    ADD CONSTRAINT notification_installations_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: notification_outbox notification_outbox_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.notification_outbox
    ADD CONSTRAINT notification_outbox_pkey PRIMARY KEY (workspace_id, id, installation_id);


--
-- Name: notification_presence notification_presence_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.notification_presence
    ADD CONSTRAINT notification_presence_pkey PRIMARY KEY (workspace_id, installation_id, source_id);


--
-- Name: plugin_installations plugin_installations_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.plugin_installations
    ADD CONSTRAINT plugin_installations_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: receipts receipts_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.receipts
    ADD CONSTRAINT receipts_pkey PRIMARY KEY (task_id, call_id);


--
-- Name: recovery_payloads recovery_payloads_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.recovery_payloads
    ADD CONSTRAINT recovery_payloads_pkey PRIMARY KEY (id);


--
-- Name: reminder_requests reminder_requests_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.reminder_requests
    ADD CONSTRAINT reminder_requests_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: reminders reminders_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.reminders
    ADD CONSTRAINT reminders_pkey PRIMARY KEY (id);


--
-- Name: requests requests_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.requests
    ADD CONSTRAINT requests_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: result_outbox result_outbox_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.result_outbox
    ADD CONSTRAINT result_outbox_pkey PRIMARY KEY (id);


--
-- Name: routine_occurrences routine_occurrences_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.routine_occurrences
    ADD CONSTRAINT routine_occurrences_pkey PRIMARY KEY (id);


--
-- Name: routine_requests routine_requests_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.routine_requests
    ADD CONSTRAINT routine_requests_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: routines routines_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.routines
    ADD CONSTRAINT routines_pkey PRIMARY KEY (id);


--
-- Name: routines routines_workspace_id_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.routines
    ADD CONSTRAINT routines_workspace_id_id_key UNIQUE (workspace_id, id);


--
-- Name: runtime_ownership runtime_ownership_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.runtime_ownership
    ADD CONSTRAINT runtime_ownership_pkey PRIMARY KEY (id);


--
-- Name: skill_operations skill_operations_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.skill_operations
    ADD CONSTRAINT skill_operations_pkey PRIMARY KEY (task_id, call_id);


--
-- Name: slack_accounts slack_accounts_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_accounts
    ADD CONSTRAINT slack_accounts_pkey PRIMARY KEY (workspace_id);


--
-- Name: slack_accounts slack_accounts_team_id_slack_user_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_accounts
    ADD CONSTRAINT slack_accounts_team_id_slack_user_id_key UNIQUE (team_id, slack_user_id);


--
-- Name: slack_conversations slack_conversations_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_conversations
    ADD CONSTRAINT slack_conversations_pkey PRIMARY KEY (id);


--
-- Name: slack_inbox slack_inbox_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_inbox
    ADD CONSTRAINT slack_inbox_pkey PRIMARY KEY (id);


--
-- Name: slack_link_codes slack_link_codes_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_link_codes
    ADD CONSTRAINT slack_link_codes_pkey PRIMARY KEY (workspace_id);


--
-- Name: slack_outbox slack_outbox_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_outbox
    ADD CONSTRAINT slack_outbox_pkey PRIMARY KEY (id);


--
-- Name: tasks tasks_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tasks
    ADD CONSTRAINT tasks_pkey PRIMARY KEY (id);


--
-- Name: tasks tasks_seq_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tasks
    ADD CONSTRAINT tasks_seq_key UNIQUE (seq);


--
-- Name: tasks tasks_workspace_id_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tasks
    ADD CONSTRAINT tasks_workspace_id_id_key UNIQUE (workspace_id, id);


--
-- Name: tenant_companies tenant_companies_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_companies
    ADD CONSTRAINT tenant_companies_pkey PRIMARY KEY (id);


--
-- Name: tenant_company_memberships tenant_company_memberships_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_company_memberships
    ADD CONSTRAINT tenant_company_memberships_pkey PRIMARY KEY (user_id);


--
-- Name: tenant_company_memberships tenant_company_memberships_workspace_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_company_memberships
    ADD CONSTRAINT tenant_company_memberships_workspace_id_key UNIQUE (workspace_id);


--
-- Name: tenant_identities tenant_identities_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_identities
    ADD CONSTRAINT tenant_identities_pkey PRIMARY KEY (issuer, subject);


--
-- Name: tenant_memberships tenant_memberships_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_memberships
    ADD CONSTRAINT tenant_memberships_pkey PRIMARY KEY (user_id, workspace_id);


--
-- Name: tenant_schema tenant_schema_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_schema
    ADD CONSTRAINT tenant_schema_pkey PRIMARY KEY (id);


--
-- Name: tenant_users tenant_users_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_users
    ADD CONSTRAINT tenant_users_pkey PRIMARY KEY (id);


--
-- Name: tenant_workspaces tenant_workspaces_id_owner_user_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_workspaces
    ADD CONSTRAINT tenant_workspaces_id_owner_user_id_key UNIQUE (id, owner_user_id);


--
-- Name: tenant_workspaces tenant_workspaces_owner_user_id_key; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_workspaces
    ADD CONSTRAINT tenant_workspaces_owner_user_id_key UNIQUE (owner_user_id);


--
-- Name: tenant_workspaces tenant_workspaces_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_workspaces
    ADD CONSTRAINT tenant_workspaces_pkey PRIMARY KEY (id);


--
-- Name: workspace_catalog workspace_catalog_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.workspace_catalog
    ADD CONSTRAINT workspace_catalog_pkey PRIMARY KEY (workspace_id, id, revision);


--
-- Name: workspace_model_settings workspace_model_settings_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.workspace_model_settings
    ADD CONSTRAINT workspace_model_settings_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: workspace_operations workspace_operations_pkey; Type: CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.workspace_operations
    ADD CONSTRAINT workspace_operations_pkey PRIMARY KEY (workspace_id, id);


--
-- Name: bot_action_requests_bot; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX bot_action_requests_bot ON __TENANT_SCHEMA__.bot_action_requests USING btree (bot_id);


--
-- Name: bot_notes_bot; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX bot_notes_bot ON __TENANT_SCHEMA__.bot_notes USING btree (bot_id);


--
-- Name: chats_bot_seq; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX chats_bot_seq ON __TENANT_SCHEMA__.chats USING btree (workspace_id, bot_id, seq);


--
-- Name: events_bot_seq; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX events_bot_seq ON __TENANT_SCHEMA__.events USING btree (workspace_id, bot_id, seq);


--
-- Name: multiplayer_threads_owner; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX multiplayer_threads_owner ON __TENANT_SCHEMA__.multiplayer_threads USING btree (workspace_id, updated_at);


--
-- Name: multiplayer_threads_requester; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX multiplayer_threads_requester ON __TENANT_SCHEMA__.multiplayer_threads USING btree (requester_workspace_id, updated_at);


--
-- Name: notification_installations_session; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX notification_installations_session ON __TENANT_SCHEMA__.notification_installations USING btree (session_id);


--
-- Name: notification_outbox_pending; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX notification_outbox_pending ON __TENANT_SCHEMA__.notification_outbox USING btree (created_at) WHERE (status = 'pending'::text);


--
-- Name: notification_presence_expiry; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX notification_presence_expiry ON __TENANT_SCHEMA__.notification_presence USING btree (expires_at);


--
-- Name: recovery_payloads_pending; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX recovery_payloads_pending ON __TENANT_SCHEMA__.recovery_payloads USING btree (id) WHERE ((payload IS NOT NULL) AND (applied_at IS NULL) AND (payload_phase = ANY (ARRAY['complete'::text, 'checkpoint'::text])));


--
-- Name: recovery_payloads_task; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX recovery_payloads_task ON __TENANT_SCHEMA__.recovery_payloads USING btree (task_id);


--
-- Name: reminders_bot; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX reminders_bot ON __TENANT_SCHEMA__.reminders USING btree (bot_id, due_at);


--
-- Name: reminders_due; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX reminders_due ON __TENANT_SCHEMA__.reminders USING btree (due_at, id) WHERE (status = 'pending'::text);


--
-- Name: result_outbox_pending; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX result_outbox_pending ON __TENANT_SCHEMA__.result_outbox USING btree (id) WHERE ((digest IS NOT NULL) AND (delivered_at IS NULL));


--
-- Name: result_outbox_task; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX result_outbox_task ON __TENANT_SCHEMA__.result_outbox USING btree (task_id);


--
-- Name: routine_history; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX routine_history ON __TENANT_SCHEMA__.routine_occurrences USING btree (routine_id, scheduled_at DESC);


--
-- Name: routine_occurrence_utc; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE UNIQUE INDEX routine_occurrence_utc ON __TENANT_SCHEMA__.routine_occurrences USING btree (routine_id, schedule_version, scheduled_at) WHERE (kind = 'scheduled'::text);


--
-- Name: routine_occurrence_wall; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE UNIQUE INDEX routine_occurrence_wall ON __TENANT_SCHEMA__.routine_occurrences USING btree (routine_id, schedule_version, local_time) WHERE (kind = 'scheduled'::text);


--
-- Name: slack_conversation_thread; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX slack_conversation_thread ON __TENANT_SCHEMA__.slack_conversations USING btree (workspace_id, thread_id);


--
-- Name: slack_inbox_pending; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX slack_inbox_pending ON __TENANT_SCHEMA__.slack_inbox USING btree (workspace_id, status, created_at);


--
-- Name: slack_outbox_pending; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX slack_outbox_pending ON __TENANT_SCHEMA__.slack_outbox USING btree (workspace_id, status, created_at);


--
-- Name: tasks_bot_created; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX tasks_bot_created ON __TENANT_SCHEMA__.tasks USING btree (workspace_id, bot_id, created_at, seq);


--
-- Name: tenant_company_memberships_company; Type: INDEX; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE INDEX tenant_company_memberships_company ON __TENANT_SCHEMA__.tenant_company_memberships USING btree (company_id);


--
-- Name: bots fence_deleted_multiplayer_bot; Type: TRIGGER; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE TRIGGER fence_deleted_multiplayer_bot AFTER UPDATE OF json ON __TENANT_SCHEMA__.bots FOR EACH ROW EXECUTE FUNCTION __TENANT_SCHEMA__.fence_deleted_multiplayer_bot();


--
-- Name: artifacts artifacts_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.artifacts
    ADD CONSTRAINT artifacts_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: artifacts artifacts_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.artifacts
    ADD CONSTRAINT artifacts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: artifacts artifacts_workspace_id_task_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.artifacts
    ADD CONSTRAINT artifacts_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id);


--
-- Name: bot_action_requests bot_action_requests_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_action_requests
    ADD CONSTRAINT bot_action_requests_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: bot_action_requests bot_action_requests_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_action_requests
    ADD CONSTRAINT bot_action_requests_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: bot_action_rules bot_action_rules_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_action_rules
    ADD CONSTRAINT bot_action_rules_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: bot_action_rules bot_action_rules_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_action_rules
    ADD CONSTRAINT bot_action_rules_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: bot_connection_grants bot_connection_grants_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_connection_grants
    ADD CONSTRAINT bot_connection_grants_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: bot_connection_grants bot_connection_grants_workspace_id_connection_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_connection_grants
    ADD CONSTRAINT bot_connection_grants_workspace_id_connection_id_fkey FOREIGN KEY (workspace_id, connection_id) REFERENCES __TENANT_SCHEMA__.connections(workspace_id, id);


--
-- Name: bot_connection_grants bot_connection_grants_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_connection_grants
    ADD CONSTRAINT bot_connection_grants_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: bot_connection_requests bot_connection_requests_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_connection_requests
    ADD CONSTRAINT bot_connection_requests_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: bot_connection_requests bot_connection_requests_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_connection_requests
    ADD CONSTRAINT bot_connection_requests_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: bot_credential_operations bot_credential_operations_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_credential_operations
    ADD CONSTRAINT bot_credential_operations_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: bot_credential_operations bot_credential_operations_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_credential_operations
    ADD CONSTRAINT bot_credential_operations_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: bot_event_deliveries bot_event_deliveries_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_event_deliveries
    ADD CONSTRAINT bot_event_deliveries_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: bot_event_deliveries bot_event_deliveries_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_event_deliveries
    ADD CONSTRAINT bot_event_deliveries_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: bot_event_triggers bot_event_triggers_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_event_triggers
    ADD CONSTRAINT bot_event_triggers_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: bot_event_triggers bot_event_triggers_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_event_triggers
    ADD CONSTRAINT bot_event_triggers_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: bot_files bot_files_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_files
    ADD CONSTRAINT bot_files_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: bot_files bot_files_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_files
    ADD CONSTRAINT bot_files_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: bot_notes bot_notes_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_notes
    ADD CONSTRAINT bot_notes_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: bot_notes bot_notes_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_notes
    ADD CONSTRAINT bot_notes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: bot_notes bot_notes_workspace_id_source_task_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_notes
    ADD CONSTRAINT bot_notes_workspace_id_source_task_id_fkey FOREIGN KEY (workspace_id, source_task_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id);


--
-- Name: bot_sandbox_bindings bot_sandbox_bindings_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_sandbox_bindings
    ADD CONSTRAINT bot_sandbox_bindings_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: bot_sandbox_bindings bot_sandbox_bindings_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_sandbox_bindings
    ADD CONSTRAINT bot_sandbox_bindings_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: bot_secret_requests bot_secret_requests_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_secret_requests
    ADD CONSTRAINT bot_secret_requests_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: bot_secret_requests bot_secret_requests_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_secret_requests
    ADD CONSTRAINT bot_secret_requests_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: bot_skills bot_skills_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_skills
    ADD CONSTRAINT bot_skills_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: bot_skills bot_skills_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_skills
    ADD CONSTRAINT bot_skills_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: bot_vault_secrets bot_vault_secrets_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_vault_secrets
    ADD CONSTRAINT bot_vault_secrets_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: bot_vault_secrets bot_vault_secrets_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bot_vault_secrets
    ADD CONSTRAINT bot_vault_secrets_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: bots bots_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.bots
    ADD CONSTRAINT bots_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: chats chats_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.chats
    ADD CONSTRAINT chats_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: chats chats_workspace_id_child_task_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.chats
    ADD CONSTRAINT chats_workspace_id_child_task_id_fkey FOREIGN KEY (workspace_id, child_task_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id);


--
-- Name: chats chats_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.chats
    ADD CONSTRAINT chats_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: chats chats_workspace_id_from_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.chats
    ADD CONSTRAINT chats_workspace_id_from_bot_id_fkey FOREIGN KEY (workspace_id, from_bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: chats chats_workspace_id_task_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.chats
    ADD CONSTRAINT chats_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id);


--
-- Name: chats chats_workspace_id_to_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.chats
    ADD CONSTRAINT chats_workspace_id_to_bot_id_fkey FOREIGN KEY (workspace_id, to_bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: connection_oauth_credentials connection_oauth_credentials_workspace_id_connection_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.connection_oauth_credentials
    ADD CONSTRAINT connection_oauth_credentials_workspace_id_connection_id_fkey FOREIGN KEY (workspace_id, connection_id) REFERENCES __TENANT_SCHEMA__.connections(workspace_id, id) ON DELETE CASCADE;


--
-- Name: connection_oauth_credentials connection_oauth_credentials_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.connection_oauth_credentials
    ADD CONSTRAINT connection_oauth_credentials_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: connections connections_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.connections
    ADD CONSTRAINT connections_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: connector_operations connector_operations_workspace_id_connection_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.connector_operations
    ADD CONSTRAINT connector_operations_workspace_id_connection_id_fkey FOREIGN KEY (workspace_id, connection_id) REFERENCES __TENANT_SCHEMA__.connections(workspace_id, id);


--
-- Name: connector_operations connector_operations_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.connector_operations
    ADD CONSTRAINT connector_operations_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: connector_operations connector_operations_workspace_id_task_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.connector_operations
    ADD CONSTRAINT connector_operations_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id);


--
-- Name: desktops desktops_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.desktops
    ADD CONSTRAINT desktops_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: desktops desktops_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.desktops
    ADD CONSTRAINT desktops_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: events events_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.events
    ADD CONSTRAINT events_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: events events_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.events
    ADD CONSTRAINT events_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: migrations migrations_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.migrations
    ADD CONSTRAINT migrations_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: multiplayer_invitations multiplayer_invitations_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_invitations
    ADD CONSTRAINT multiplayer_invitations_user_id_fkey FOREIGN KEY (user_id) REFERENCES __TENANT_SCHEMA__.tenant_users(id);


--
-- Name: multiplayer_invitations multiplayer_invitations_user_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_invitations
    ADD CONSTRAINT multiplayer_invitations_user_workspace_id_fkey FOREIGN KEY (user_workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: multiplayer_invitations multiplayer_invitations_user_workspace_id_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_invitations
    ADD CONSTRAINT multiplayer_invitations_user_workspace_id_user_id_fkey FOREIGN KEY (user_workspace_id, user_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id, owner_user_id);


--
-- Name: multiplayer_invitations multiplayer_invitations_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_invitations
    ADD CONSTRAINT multiplayer_invitations_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.multiplayer_publications(workspace_id, bot_id) ON DELETE CASCADE;


--
-- Name: multiplayer_invitations multiplayer_invitations_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_invitations
    ADD CONSTRAINT multiplayer_invitations_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: multiplayer_members multiplayer_members_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_members
    ADD CONSTRAINT multiplayer_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES __TENANT_SCHEMA__.tenant_users(id);


--
-- Name: multiplayer_members multiplayer_members_user_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_members
    ADD CONSTRAINT multiplayer_members_user_workspace_id_fkey FOREIGN KEY (user_workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: multiplayer_members multiplayer_members_user_workspace_id_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_members
    ADD CONSTRAINT multiplayer_members_user_workspace_id_user_id_fkey FOREIGN KEY (user_workspace_id, user_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id, owner_user_id);


--
-- Name: multiplayer_members multiplayer_members_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_members
    ADD CONSTRAINT multiplayer_members_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.multiplayer_publications(workspace_id, bot_id) ON DELETE CASCADE;


--
-- Name: multiplayer_members multiplayer_members_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_members
    ADD CONSTRAINT multiplayer_members_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: multiplayer_messages multiplayer_messages_author_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_messages
    ADD CONSTRAINT multiplayer_messages_author_user_id_fkey FOREIGN KEY (author_user_id) REFERENCES __TENANT_SCHEMA__.tenant_users(id);


--
-- Name: multiplayer_messages multiplayer_messages_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_messages
    ADD CONSTRAINT multiplayer_messages_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: multiplayer_messages multiplayer_messages_workspace_id_task_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_messages
    ADD CONSTRAINT multiplayer_messages_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id);


--
-- Name: multiplayer_messages multiplayer_messages_workspace_id_thread_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_messages
    ADD CONSTRAINT multiplayer_messages_workspace_id_thread_id_fkey FOREIGN KEY (workspace_id, thread_id) REFERENCES __TENANT_SCHEMA__.multiplayer_threads(workspace_id, id) ON DELETE CASCADE;


--
-- Name: multiplayer_outgoing multiplayer_outgoing_company_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_outgoing
    ADD CONSTRAINT multiplayer_outgoing_company_id_fkey FOREIGN KEY (company_id) REFERENCES __TENANT_SCHEMA__.tenant_companies(id);


--
-- Name: multiplayer_outgoing multiplayer_outgoing_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_outgoing
    ADD CONSTRAINT multiplayer_outgoing_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id) ON DELETE CASCADE;


--
-- Name: multiplayer_outgoing multiplayer_outgoing_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_outgoing
    ADD CONSTRAINT multiplayer_outgoing_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: multiplayer_publications multiplayer_publications_company_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_publications
    ADD CONSTRAINT multiplayer_publications_company_id_fkey FOREIGN KEY (company_id) REFERENCES __TENANT_SCHEMA__.tenant_companies(id);


--
-- Name: multiplayer_publications multiplayer_publications_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_publications
    ADD CONSTRAINT multiplayer_publications_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id) ON DELETE CASCADE;


--
-- Name: multiplayer_publications multiplayer_publications_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_publications
    ADD CONSTRAINT multiplayer_publications_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: multiplayer_receipts multiplayer_receipts_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_receipts
    ADD CONSTRAINT multiplayer_receipts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: multiplayer_threads multiplayer_threads_requester_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_threads
    ADD CONSTRAINT multiplayer_threads_requester_user_id_fkey FOREIGN KEY (requester_user_id) REFERENCES __TENANT_SCHEMA__.tenant_users(id);


--
-- Name: multiplayer_threads multiplayer_threads_requester_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_threads
    ADD CONSTRAINT multiplayer_threads_requester_workspace_id_fkey FOREIGN KEY (requester_workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: multiplayer_threads multiplayer_threads_requester_workspace_id_requester_user__fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_threads
    ADD CONSTRAINT multiplayer_threads_requester_workspace_id_requester_user__fkey FOREIGN KEY (requester_workspace_id, requester_user_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id, owner_user_id);


--
-- Name: multiplayer_threads multiplayer_threads_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_threads
    ADD CONSTRAINT multiplayer_threads_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.multiplayer_publications(workspace_id, bot_id) ON DELETE CASCADE;


--
-- Name: multiplayer_threads multiplayer_threads_workspace_id_execution_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_threads
    ADD CONSTRAINT multiplayer_threads_workspace_id_execution_bot_id_fkey FOREIGN KEY (workspace_id, execution_bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: multiplayer_threads multiplayer_threads_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.multiplayer_threads
    ADD CONSTRAINT multiplayer_threads_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: note_requests note_requests_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.note_requests
    ADD CONSTRAINT note_requests_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: note_requests note_requests_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.note_requests
    ADD CONSTRAINT note_requests_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: notification_installations notification_installations_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.notification_installations
    ADD CONSTRAINT notification_installations_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: notification_outbox notification_outbox_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.notification_outbox
    ADD CONSTRAINT notification_outbox_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id) ON DELETE CASCADE;


--
-- Name: notification_outbox notification_outbox_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.notification_outbox
    ADD CONSTRAINT notification_outbox_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: notification_outbox notification_outbox_workspace_id_installation_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.notification_outbox
    ADD CONSTRAINT notification_outbox_workspace_id_installation_id_fkey FOREIGN KEY (workspace_id, installation_id) REFERENCES __TENANT_SCHEMA__.notification_installations(workspace_id, id) ON DELETE CASCADE;


--
-- Name: notification_presence notification_presence_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.notification_presence
    ADD CONSTRAINT notification_presence_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: notification_presence notification_presence_workspace_id_installation_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.notification_presence
    ADD CONSTRAINT notification_presence_workspace_id_installation_id_fkey FOREIGN KEY (workspace_id, installation_id) REFERENCES __TENANT_SCHEMA__.notification_installations(workspace_id, id) ON DELETE CASCADE;


--
-- Name: plugin_installations plugin_installations_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.plugin_installations
    ADD CONSTRAINT plugin_installations_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: receipts receipts_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.receipts
    ADD CONSTRAINT receipts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: receipts receipts_workspace_id_task_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.receipts
    ADD CONSTRAINT receipts_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id);


--
-- Name: recovery_payloads recovery_payloads_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.recovery_payloads
    ADD CONSTRAINT recovery_payloads_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: recovery_payloads recovery_payloads_workspace_id_task_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.recovery_payloads
    ADD CONSTRAINT recovery_payloads_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id) ON DELETE CASCADE;


--
-- Name: reminder_requests reminder_requests_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.reminder_requests
    ADD CONSTRAINT reminder_requests_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: reminder_requests reminder_requests_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.reminder_requests
    ADD CONSTRAINT reminder_requests_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: reminders reminders_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.reminders
    ADD CONSTRAINT reminders_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: reminders reminders_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.reminders
    ADD CONSTRAINT reminders_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: requests requests_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.requests
    ADD CONSTRAINT requests_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: requests requests_workspace_id_task_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.requests
    ADD CONSTRAINT requests_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id);


--
-- Name: result_outbox result_outbox_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.result_outbox
    ADD CONSTRAINT result_outbox_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: result_outbox result_outbox_workspace_id_task_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.result_outbox
    ADD CONSTRAINT result_outbox_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id) ON DELETE CASCADE;


--
-- Name: routine_occurrences routine_occurrences_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.routine_occurrences
    ADD CONSTRAINT routine_occurrences_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: routine_occurrences routine_occurrences_workspace_id_routine_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.routine_occurrences
    ADD CONSTRAINT routine_occurrences_workspace_id_routine_id_fkey FOREIGN KEY (workspace_id, routine_id) REFERENCES __TENANT_SCHEMA__.routines(workspace_id, id);


--
-- Name: routine_occurrences routine_occurrences_workspace_id_task_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.routine_occurrences
    ADD CONSTRAINT routine_occurrences_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id);


--
-- Name: routine_requests routine_requests_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.routine_requests
    ADD CONSTRAINT routine_requests_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: routine_requests routine_requests_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.routine_requests
    ADD CONSTRAINT routine_requests_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: routines routines_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.routines
    ADD CONSTRAINT routines_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: routines routines_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.routines
    ADD CONSTRAINT routines_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: skill_operations skill_operations_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.skill_operations
    ADD CONSTRAINT skill_operations_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: skill_operations skill_operations_workspace_id_task_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.skill_operations
    ADD CONSTRAINT skill_operations_workspace_id_task_id_fkey FOREIGN KEY (workspace_id, task_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id);


--
-- Name: slack_accounts slack_accounts_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_accounts
    ADD CONSTRAINT slack_accounts_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: slack_accounts slack_accounts_workspace_id_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_accounts
    ADD CONSTRAINT slack_accounts_workspace_id_user_id_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id, owner_user_id);


--
-- Name: slack_conversations slack_conversations_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_conversations
    ADD CONSTRAINT slack_conversations_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id) ON DELETE CASCADE;


--
-- Name: slack_conversations slack_conversations_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_conversations
    ADD CONSTRAINT slack_conversations_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: slack_inbox slack_inbox_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_inbox
    ADD CONSTRAINT slack_inbox_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: slack_link_codes slack_link_codes_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_link_codes
    ADD CONSTRAINT slack_link_codes_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: slack_link_codes slack_link_codes_workspace_id_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_link_codes
    ADD CONSTRAINT slack_link_codes_workspace_id_user_id_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id, owner_user_id);


--
-- Name: slack_outbox slack_outbox_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.slack_outbox
    ADD CONSTRAINT slack_outbox_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: tasks tasks_workspace_id_authorization_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tasks
    ADD CONSTRAINT tasks_workspace_id_authorization_user_id_fkey FOREIGN KEY (workspace_id, authorization_user_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id, owner_user_id);


--
-- Name: tasks tasks_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tasks
    ADD CONSTRAINT tasks_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: tasks tasks_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tasks
    ADD CONSTRAINT tasks_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: tasks tasks_workspace_id_parent_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tasks
    ADD CONSTRAINT tasks_workspace_id_parent_id_fkey FOREIGN KEY (workspace_id, parent_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: tasks tasks_workspace_id_root_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tasks
    ADD CONSTRAINT tasks_workspace_id_root_id_fkey FOREIGN KEY (workspace_id, root_id) REFERENCES __TENANT_SCHEMA__.tasks(workspace_id, id) DEFERRABLE INITIALLY DEFERRED;


--
-- Name: tenant_company_memberships tenant_company_memberships_company_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_company_memberships
    ADD CONSTRAINT tenant_company_memberships_company_id_fkey FOREIGN KEY (company_id) REFERENCES __TENANT_SCHEMA__.tenant_companies(id);


--
-- Name: tenant_company_memberships tenant_company_memberships_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_company_memberships
    ADD CONSTRAINT tenant_company_memberships_user_id_fkey FOREIGN KEY (user_id) REFERENCES __TENANT_SCHEMA__.tenant_users(id);


--
-- Name: tenant_company_memberships tenant_company_memberships_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_company_memberships
    ADD CONSTRAINT tenant_company_memberships_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: tenant_company_memberships tenant_company_memberships_workspace_id_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_company_memberships
    ADD CONSTRAINT tenant_company_memberships_workspace_id_user_id_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id, owner_user_id);


--
-- Name: tenant_identities tenant_identities_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_identities
    ADD CONSTRAINT tenant_identities_user_id_fkey FOREIGN KEY (user_id) REFERENCES __TENANT_SCHEMA__.tenant_users(id);


--
-- Name: tenant_memberships tenant_memberships_workspace_id_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_memberships
    ADD CONSTRAINT tenant_memberships_workspace_id_user_id_fkey FOREIGN KEY (workspace_id, user_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id, owner_user_id);


--
-- Name: tenant_workspaces tenant_workspaces_owner_user_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.tenant_workspaces
    ADD CONSTRAINT tenant_workspaces_owner_user_id_fkey FOREIGN KEY (owner_user_id) REFERENCES __TENANT_SCHEMA__.tenant_users(id);


--
-- Name: workspace_catalog workspace_catalog_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.workspace_catalog
    ADD CONSTRAINT workspace_catalog_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: workspace_model_settings workspace_model_settings_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.workspace_model_settings
    ADD CONSTRAINT workspace_model_settings_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: workspace_operations workspace_operations_workspace_id_bot_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.workspace_operations
    ADD CONSTRAINT workspace_operations_workspace_id_bot_id_fkey FOREIGN KEY (workspace_id, bot_id) REFERENCES __TENANT_SCHEMA__.bots(workspace_id, id);


--
-- Name: workspace_operations workspace_operations_workspace_id_fkey; Type: FK CONSTRAINT; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE ONLY __TENANT_SCHEMA__.workspace_operations
    ADD CONSTRAINT workspace_operations_workspace_id_fkey FOREIGN KEY (workspace_id) REFERENCES __TENANT_SCHEMA__.tenant_workspaces(id);


--
-- Name: artifacts; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.artifacts ENABLE ROW LEVEL SECURITY;

--
-- Name: bot_action_requests; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bot_action_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: bot_action_rules; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bot_action_rules ENABLE ROW LEVEL SECURITY;

--
-- Name: bot_connection_grants; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bot_connection_grants ENABLE ROW LEVEL SECURITY;

--
-- Name: bot_connection_requests; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bot_connection_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: bot_credential_operations; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bot_credential_operations ENABLE ROW LEVEL SECURITY;

--
-- Name: bot_event_deliveries; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bot_event_deliveries ENABLE ROW LEVEL SECURITY;

--
-- Name: bot_event_triggers; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bot_event_triggers ENABLE ROW LEVEL SECURITY;

--
-- Name: bot_files; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bot_files ENABLE ROW LEVEL SECURITY;

--
-- Name: bot_notes; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bot_notes ENABLE ROW LEVEL SECURITY;

--
-- Name: bot_sandbox_bindings; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bot_sandbox_bindings ENABLE ROW LEVEL SECURITY;

--
-- Name: bot_secret_requests; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bot_secret_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: bot_skills; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bot_skills ENABLE ROW LEVEL SECURITY;

--
-- Name: bot_vault_secrets; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bot_vault_secrets ENABLE ROW LEVEL SECURITY;

--
-- Name: bots; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.bots ENABLE ROW LEVEL SECURITY;

--
-- Name: chats; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.chats ENABLE ROW LEVEL SECURITY;

--
-- Name: connection_oauth_credentials; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.connection_oauth_credentials ENABLE ROW LEVEL SECURITY;

--
-- Name: connections; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.connections ENABLE ROW LEVEL SECURITY;

--
-- Name: connector_operations; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.connector_operations ENABLE ROW LEVEL SECURITY;

--
-- Name: desktops; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.desktops ENABLE ROW LEVEL SECURITY;

--
-- Name: events; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.events ENABLE ROW LEVEL SECURITY;

--
-- Name: migrations; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.migrations ENABLE ROW LEVEL SECURITY;

--
-- Name: multiplayer_invitations; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.multiplayer_invitations ENABLE ROW LEVEL SECURITY;

--
-- Name: multiplayer_members; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.multiplayer_members ENABLE ROW LEVEL SECURITY;

--
-- Name: multiplayer_messages; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.multiplayer_messages ENABLE ROW LEVEL SECURITY;

--
-- Name: multiplayer_outgoing; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.multiplayer_outgoing ENABLE ROW LEVEL SECURITY;

--
-- Name: multiplayer_publications; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.multiplayer_publications ENABLE ROW LEVEL SECURITY;

--
-- Name: multiplayer_invitations multiplayer_read; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY multiplayer_read ON __TENANT_SCHEMA__.multiplayer_invitations FOR SELECT TO __RUNTIME_ROLE__ USING ((user_workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: multiplayer_members multiplayer_read; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY multiplayer_read ON __TENANT_SCHEMA__.multiplayer_members FOR SELECT TO __RUNTIME_ROLE__ USING ((user_workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: multiplayer_messages multiplayer_read; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY multiplayer_read ON __TENANT_SCHEMA__.multiplayer_messages FOR SELECT TO __RUNTIME_ROLE__ USING ((EXISTS ( SELECT 1
   FROM __TENANT_SCHEMA__.multiplayer_threads t
  WHERE (t.id = multiplayer_messages.thread_id))));


--
-- Name: multiplayer_outgoing multiplayer_read; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY multiplayer_read ON __TENANT_SCHEMA__.multiplayer_outgoing FOR SELECT TO __RUNTIME_ROLE__ USING ((EXISTS ( SELECT 1
   FROM ((((__TENANT_SCHEMA__.tenant_company_memberships cm
     JOIN __TENANT_SCHEMA__.tenant_companies c ON ((c.id = cm.company_id)))
     JOIN __TENANT_SCHEMA__.tenant_users u ON ((u.id = cm.user_id)))
     JOIN __TENANT_SCHEMA__.tenant_workspaces w ON ((w.id = cm.workspace_id)))
     JOIN __TENANT_SCHEMA__.tenant_memberships m ON (((m.workspace_id = w.id) AND (m.user_id = u.id))))
  WHERE ((cm.workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)) AND (cm.company_id = multiplayer_outgoing.company_id) AND cm.active AND c.active AND u.active AND w.active AND m.active AND (EXISTS ( SELECT 1
           FROM (((__TENANT_SCHEMA__.tenant_company_memberships oc
             JOIN __TENANT_SCHEMA__.tenant_users ou ON ((ou.id = oc.user_id)))
             JOIN __TENANT_SCHEMA__.tenant_workspaces ow ON ((ow.id = oc.workspace_id)))
             JOIN __TENANT_SCHEMA__.tenant_memberships om ON (((om.workspace_id = ow.id) AND (om.user_id = ou.id))))
          WHERE ((oc.workspace_id = multiplayer_outgoing.workspace_id) AND (oc.company_id = cm.company_id) AND oc.active AND ou.active AND ow.active AND om.active)))))));


--
-- Name: multiplayer_publications multiplayer_read; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY multiplayer_read ON __TENANT_SCHEMA__.multiplayer_publications FOR SELECT TO __RUNTIME_ROLE__ USING (((EXISTS ( SELECT 1
   FROM ((((__TENANT_SCHEMA__.tenant_company_memberships cm
     JOIN __TENANT_SCHEMA__.tenant_companies c ON ((c.id = cm.company_id)))
     JOIN __TENANT_SCHEMA__.tenant_users u ON ((u.id = cm.user_id)))
     JOIN __TENANT_SCHEMA__.tenant_workspaces w ON ((w.id = cm.workspace_id)))
     JOIN __TENANT_SCHEMA__.tenant_memberships m ON (((m.workspace_id = w.id) AND (m.user_id = u.id))))
  WHERE ((cm.workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)) AND (cm.company_id = multiplayer_publications.company_id) AND cm.active AND c.active AND u.active AND w.active AND m.active AND (EXISTS ( SELECT 1
           FROM (((__TENANT_SCHEMA__.tenant_company_memberships oc
             JOIN __TENANT_SCHEMA__.tenant_users ou ON ((ou.id = oc.user_id)))
             JOIN __TENANT_SCHEMA__.tenant_workspaces ow ON ((ow.id = oc.workspace_id)))
             JOIN __TENANT_SCHEMA__.tenant_memberships om ON (((om.workspace_id = ow.id) AND (om.user_id = ou.id))))
          WHERE ((oc.workspace_id = multiplayer_publications.workspace_id) AND (oc.company_id = cm.company_id) AND oc.active AND ou.active AND ow.active AND om.active)))))) AND (visibility <> 'private'::text) AND ((EXISTS ( SELECT 1
   FROM __TENANT_SCHEMA__.multiplayer_invitations mi
  WHERE ((mi.bot_id = multiplayer_publications.bot_id) AND (mi.user_workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)) AND (mi.status = 'pending'::text) AND ((mi.expires_at)::numeric > (EXTRACT(epoch FROM now()) * (1000)::numeric))))) OR ((NOT (EXISTS ( SELECT 1
   FROM __TENANT_SCHEMA__.multiplayer_members denied
  WHERE ((denied.bot_id = multiplayer_publications.bot_id) AND (denied.user_workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)) AND (NOT denied.active))))) AND ((visibility = 'company'::text) OR (EXISTS ( SELECT 1
   FROM __TENANT_SCHEMA__.multiplayer_members mm
  WHERE ((mm.bot_id = multiplayer_publications.bot_id) AND (mm.user_workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)) AND mm.active))))))));


--
-- Name: multiplayer_threads multiplayer_read; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY multiplayer_read ON __TENANT_SCHEMA__.multiplayer_threads FOR SELECT TO __RUNTIME_ROLE__ USING ((((requester_workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)) OR (NULLIF(current_setting('app.workspace_id'::text, true), ''::text) = ANY (participant_workspace_ids))) AND (status <> ALL (ARRAY['revoked'::text, 'expired'::text])) AND (EXISTS ( SELECT 1
   FROM __TENANT_SCHEMA__.multiplayer_publications p
  WHERE ((p.bot_id = multiplayer_threads.bot_id) AND (p.visibility <> 'private'::text))))));


--
-- Name: multiplayer_receipts; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.multiplayer_receipts ENABLE ROW LEVEL SECURITY;

--
-- Name: multiplayer_threads; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.multiplayer_threads ENABLE ROW LEVEL SECURITY;

--
-- Name: note_requests; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.note_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: notification_installations; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.notification_installations ENABLE ROW LEVEL SECURITY;

--
-- Name: notification_outbox; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.notification_outbox ENABLE ROW LEVEL SECURITY;

--
-- Name: notification_presence; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.notification_presence ENABLE ROW LEVEL SECURITY;

--
-- Name: plugin_installations; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.plugin_installations ENABLE ROW LEVEL SECURITY;

--
-- Name: receipts; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.receipts ENABLE ROW LEVEL SECURITY;

--
-- Name: recovery_payloads; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.recovery_payloads ENABLE ROW LEVEL SECURITY;

--
-- Name: reminder_requests; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.reminder_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: reminders; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.reminders ENABLE ROW LEVEL SECURITY;

--
-- Name: requests; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.requests ENABLE ROW LEVEL SECURITY;

--
-- Name: result_outbox; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.result_outbox ENABLE ROW LEVEL SECURITY;

--
-- Name: routine_occurrences; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.routine_occurrences ENABLE ROW LEVEL SECURITY;

--
-- Name: routine_requests; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.routine_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: routines; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.routines ENABLE ROW LEVEL SECURITY;

--
-- Name: skill_operations; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.skill_operations ENABLE ROW LEVEL SECURITY;

--
-- Name: slack_accounts; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.slack_accounts ENABLE ROW LEVEL SECURITY;

--
-- Name: slack_conversations; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.slack_conversations ENABLE ROW LEVEL SECURITY;

--
-- Name: slack_accounts slack_identity_lookup; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY slack_identity_lookup ON __TENANT_SCHEMA__.slack_accounts FOR SELECT TO render_bots USING (true);


--
-- Name: slack_inbox; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.slack_inbox ENABLE ROW LEVEL SECURITY;

--
-- Name: slack_link_codes; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.slack_link_codes ENABLE ROW LEVEL SECURITY;

--
-- Name: slack_outbox; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.slack_outbox ENABLE ROW LEVEL SECURITY;

--
-- Name: tasks; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.tasks ENABLE ROW LEVEL SECURITY;

--
-- Name: workspace_catalog; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.workspace_catalog ENABLE ROW LEVEL SECURITY;

--
-- Name: artifacts workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.artifacts USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bot_action_requests workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bot_action_requests USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bot_action_rules workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bot_action_rules USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bot_connection_grants workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bot_connection_grants USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bot_connection_requests workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bot_connection_requests USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bot_credential_operations workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bot_credential_operations USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bot_event_deliveries workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bot_event_deliveries USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bot_event_triggers workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bot_event_triggers USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bot_files workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bot_files USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bot_notes workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bot_notes USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bot_sandbox_bindings workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bot_sandbox_bindings USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bot_secret_requests workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bot_secret_requests USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bot_skills workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bot_skills USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bot_vault_secrets workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bot_vault_secrets USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: bots workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.bots USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: chats workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.chats USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: connection_oauth_credentials workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.connection_oauth_credentials USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: connections workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.connections USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: connector_operations workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.connector_operations USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: desktops workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.desktops USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: events workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.events USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: migrations workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.migrations USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: multiplayer_invitations workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.multiplayer_invitations USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: multiplayer_members workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.multiplayer_members USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: multiplayer_messages workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.multiplayer_messages USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: multiplayer_outgoing workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.multiplayer_outgoing USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: multiplayer_publications workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.multiplayer_publications USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: multiplayer_receipts workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.multiplayer_receipts USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: multiplayer_threads workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.multiplayer_threads USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: note_requests workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.note_requests USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: notification_installations workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.notification_installations USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: notification_outbox workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.notification_outbox USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: notification_presence workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.notification_presence USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: plugin_installations workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.plugin_installations USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: receipts workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.receipts USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: recovery_payloads workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.recovery_payloads USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: reminder_requests workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.reminder_requests USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: reminders workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.reminders USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: requests workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.requests USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: result_outbox workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.result_outbox USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: routine_occurrences workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.routine_occurrences USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: routine_requests workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.routine_requests USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: routines workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.routines USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: skill_operations workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.skill_operations USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: slack_accounts workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.slack_accounts USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: slack_conversations workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.slack_conversations USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: slack_inbox workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.slack_inbox USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: slack_link_codes workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.slack_link_codes USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: slack_outbox workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.slack_outbox USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: tasks workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.tasks USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: workspace_catalog workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.workspace_catalog USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: workspace_model_settings workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.workspace_model_settings USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: workspace_operations workspace_isolation; Type: POLICY; Schema: __TENANT_SCHEMA__; Owner: -
--

CREATE POLICY workspace_isolation ON __TENANT_SCHEMA__.workspace_operations USING ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text))) WITH CHECK ((workspace_id = NULLIF(current_setting('app.workspace_id'::text, true), ''::text)));


--
-- Name: workspace_model_settings; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.workspace_model_settings ENABLE ROW LEVEL SECURITY;

--
-- Name: workspace_operations; Type: ROW SECURITY; Schema: __TENANT_SCHEMA__; Owner: -
--

ALTER TABLE __TENANT_SCHEMA__.workspace_operations ENABLE ROW LEVEL SECURITY;

--
-- Name: SCHEMA __TENANT_SCHEMA__; Type: ACL; Schema: -; Owner: -
--

GRANT USAGE ON SCHEMA __TENANT_SCHEMA__ TO __RUNTIME_ROLE__;


--
-- Name: FUNCTION fence_deleted_multiplayer_bot(); Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

REVOKE ALL ON FUNCTION __TENANT_SCHEMA__.fence_deleted_multiplayer_bot() FROM PUBLIC;


--
-- Name: FUNCTION onboard_render_okta(p_subject text, p_name text); Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

REVOKE ALL ON FUNCTION __TENANT_SCHEMA__.onboard_render_okta(p_subject text, p_name text) FROM PUBLIC;
GRANT ALL ON FUNCTION __TENANT_SCHEMA__.onboard_render_okta(p_subject text, p_name text) TO __RUNTIME_ROLE__;


--
-- Name: FUNCTION resolve_slack_account(team text, slack_user text); Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

REVOKE ALL ON FUNCTION __TENANT_SCHEMA__.resolve_slack_account(team text, slack_user text) FROM PUBLIC;
GRANT ALL ON FUNCTION __TENANT_SCHEMA__.resolve_slack_account(team text, slack_user text) TO __RUNTIME_ROLE__;


--
-- Name: TABLE artifacts; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.artifacts TO __RUNTIME_ROLE__;


--
-- Name: SEQUENCE artifacts_seq_seq; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,USAGE ON SEQUENCE __TENANT_SCHEMA__.artifacts_seq_seq TO __RUNTIME_ROLE__;


--
-- Name: TABLE bot_action_requests; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bot_action_requests TO __RUNTIME_ROLE__;


--
-- Name: TABLE bot_action_rules; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bot_action_rules TO __RUNTIME_ROLE__;


--
-- Name: TABLE bot_connection_grants; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bot_connection_grants TO __RUNTIME_ROLE__;


--
-- Name: TABLE bot_connection_requests; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bot_connection_requests TO __RUNTIME_ROLE__;


--
-- Name: TABLE bot_credential_operations; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bot_credential_operations TO __RUNTIME_ROLE__;


--
-- Name: TABLE bot_event_deliveries; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bot_event_deliveries TO __RUNTIME_ROLE__;


--
-- Name: TABLE bot_event_triggers; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bot_event_triggers TO __RUNTIME_ROLE__;


--
-- Name: TABLE bot_files; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bot_files TO __RUNTIME_ROLE__;


--
-- Name: TABLE bot_notes; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bot_notes TO __RUNTIME_ROLE__;


--
-- Name: TABLE bot_sandbox_bindings; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bot_sandbox_bindings TO __RUNTIME_ROLE__;


--
-- Name: TABLE bot_secret_requests; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bot_secret_requests TO __RUNTIME_ROLE__;


--
-- Name: TABLE bot_skills; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bot_skills TO __RUNTIME_ROLE__;


--
-- Name: TABLE bot_vault_secrets; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bot_vault_secrets TO __RUNTIME_ROLE__;


--
-- Name: TABLE bots; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.bots TO __RUNTIME_ROLE__;


--
-- Name: SEQUENCE bots_seq_seq; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,USAGE ON SEQUENCE __TENANT_SCHEMA__.bots_seq_seq TO __RUNTIME_ROLE__;


--
-- Name: TABLE chats; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.chats TO __RUNTIME_ROLE__;


--
-- Name: SEQUENCE chats_seq_seq; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,USAGE ON SEQUENCE __TENANT_SCHEMA__.chats_seq_seq TO __RUNTIME_ROLE__;


--
-- Name: TABLE connection_oauth_credentials; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.connection_oauth_credentials TO __RUNTIME_ROLE__;


--
-- Name: TABLE connections; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.connections TO __RUNTIME_ROLE__;


--
-- Name: TABLE connector_operations; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.connector_operations TO __RUNTIME_ROLE__;


--
-- Name: TABLE desktops; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.desktops TO __RUNTIME_ROLE__;


--
-- Name: SEQUENCE desktops_seq_seq; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,USAGE ON SEQUENCE __TENANT_SCHEMA__.desktops_seq_seq TO __RUNTIME_ROLE__;


--
-- Name: TABLE events; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.events TO __RUNTIME_ROLE__;


--
-- Name: SEQUENCE events_seq_seq; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,USAGE ON SEQUENCE __TENANT_SCHEMA__.events_seq_seq TO __RUNTIME_ROLE__;


--
-- Name: TABLE migrations; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.migrations TO __RUNTIME_ROLE__;


--
-- Name: TABLE multiplayer_invitations; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.multiplayer_invitations TO __RUNTIME_ROLE__;


--
-- Name: TABLE multiplayer_members; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.multiplayer_members TO __RUNTIME_ROLE__;


--
-- Name: TABLE multiplayer_messages; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.multiplayer_messages TO __RUNTIME_ROLE__;


--
-- Name: TABLE multiplayer_outgoing; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.multiplayer_outgoing TO __RUNTIME_ROLE__;


--
-- Name: TABLE multiplayer_publications; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.multiplayer_publications TO __RUNTIME_ROLE__;


--
-- Name: TABLE multiplayer_receipts; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.multiplayer_receipts TO __RUNTIME_ROLE__;


--
-- Name: TABLE multiplayer_threads; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.multiplayer_threads TO __RUNTIME_ROLE__;


--
-- Name: TABLE note_requests; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.note_requests TO __RUNTIME_ROLE__;


--
-- Name: TABLE notification_installations; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.notification_installations TO __RUNTIME_ROLE__;


--
-- Name: TABLE notification_outbox; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.notification_outbox TO __RUNTIME_ROLE__;


--
-- Name: TABLE notification_presence; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.notification_presence TO __RUNTIME_ROLE__;


--
-- Name: TABLE plugin_installations; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.plugin_installations TO __RUNTIME_ROLE__;


--
-- Name: TABLE receipts; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.receipts TO __RUNTIME_ROLE__;


--
-- Name: TABLE recovery_payloads; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.recovery_payloads TO __RUNTIME_ROLE__;


--
-- Name: TABLE reminder_requests; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.reminder_requests TO __RUNTIME_ROLE__;


--
-- Name: TABLE reminders; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.reminders TO __RUNTIME_ROLE__;


--
-- Name: TABLE requests; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.requests TO __RUNTIME_ROLE__;


--
-- Name: TABLE result_outbox; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.result_outbox TO __RUNTIME_ROLE__;


--
-- Name: TABLE routine_occurrences; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.routine_occurrences TO __RUNTIME_ROLE__;


--
-- Name: TABLE routine_requests; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.routine_requests TO __RUNTIME_ROLE__;


--
-- Name: TABLE routines; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.routines TO __RUNTIME_ROLE__;


--
-- Name: TABLE runtime_ownership; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,UPDATE ON TABLE __TENANT_SCHEMA__.runtime_ownership TO __RUNTIME_ROLE__;


--
-- Name: TABLE skill_operations; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.skill_operations TO __RUNTIME_ROLE__;


--
-- Name: TABLE slack_accounts; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.slack_accounts TO __RUNTIME_ROLE__;


--
-- Name: TABLE slack_conversations; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.slack_conversations TO __RUNTIME_ROLE__;


--
-- Name: TABLE slack_inbox; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.slack_inbox TO __RUNTIME_ROLE__;


--
-- Name: TABLE slack_link_codes; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.slack_link_codes TO __RUNTIME_ROLE__;


--
-- Name: TABLE slack_outbox; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.slack_outbox TO __RUNTIME_ROLE__;


--
-- Name: TABLE tasks; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.tasks TO __RUNTIME_ROLE__;


--
-- Name: SEQUENCE tasks_seq_seq; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,USAGE ON SEQUENCE __TENANT_SCHEMA__.tasks_seq_seq TO __RUNTIME_ROLE__;


--
-- Name: TABLE tenant_companies; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT ON TABLE __TENANT_SCHEMA__.tenant_companies TO __RUNTIME_ROLE__;


--
-- Name: TABLE tenant_company_memberships; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT ON TABLE __TENANT_SCHEMA__.tenant_company_memberships TO __RUNTIME_ROLE__;


--
-- Name: TABLE tenant_identities; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT ON TABLE __TENANT_SCHEMA__.tenant_identities TO __RUNTIME_ROLE__;


--
-- Name: TABLE tenant_memberships; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT ON TABLE __TENANT_SCHEMA__.tenant_memberships TO __RUNTIME_ROLE__;


--
-- Name: TABLE tenant_schema; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT ON TABLE __TENANT_SCHEMA__.tenant_schema TO __RUNTIME_ROLE__;


--
-- Name: TABLE tenant_users; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT ON TABLE __TENANT_SCHEMA__.tenant_users TO __RUNTIME_ROLE__;


--
-- Name: TABLE tenant_workspaces; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT ON TABLE __TENANT_SCHEMA__.tenant_workspaces TO __RUNTIME_ROLE__;


--
-- Name: TABLE workspace_catalog; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.workspace_catalog TO __RUNTIME_ROLE__;


--
-- Name: TABLE workspace_model_settings; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.workspace_model_settings TO __RUNTIME_ROLE__;


--
-- Name: TABLE workspace_operations; Type: ACL; Schema: __TENANT_SCHEMA__; Owner: -
--

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE __TENANT_SCHEMA__.workspace_operations TO __RUNTIME_ROLE__;


--
-- PostgreSQL database dump complete
--
