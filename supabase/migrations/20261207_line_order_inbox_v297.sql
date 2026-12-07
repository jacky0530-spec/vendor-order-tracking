-- YiYi B2B V2.97, 2026-12-07. Applied to production via direct Supabase SQL.
-- Emergency verified LINE webhook inbox, inaccessible through public Data API.
CREATE TABLE IF NOT EXISTS private.line_order_inbox (
  message_id text PRIMARY KEY,
  event_type text NOT NULL CHECK(event_type IN ('message','unsend')),
  event_payload jsonb NOT NULL,
  source_id text,
  event_timestamp timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'queued'
    CHECK(status IN ('queued','processing','processed','needs_review')),
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
  last_error text,
  last_attempt_at timestamptz,
  processed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  lease_expires_at timestamptz,
  retry_after timestamptz,
  CONSTRAINT line_inbox_id_length CHECK(length(message_id) BETWEEN 6 AND 140)
);
CREATE INDEX IF NOT EXISTS line_order_inbox_due ON private.line_order_inbox(received_at)
 WHERE status='queued';
CREATE INDEX IF NOT EXISTS line_inbox_pending_retry_idx ON private.line_order_inbox(retry_after,received_at)
 WHERE status IN ('queued','processing');
REVOKE ALL ON TABLE private.line_order_inbox FROM PUBLIC,anon,authenticated;
COMMENT ON TABLE private.line_order_inbox IS
 'Verified LINE webhook inbox for buffering PGRST303 outages; direct Postgres only, private schema.';
-- Execute this SQL once, not in a migration transaction with unrelated jobs.
SELECT cron.schedule('line_order_inbox_drain_every_minute','* * * * *',$job$
 SELECT net.http_post(
  url:='https://qibeuakrryqjaiwbcorg.supabase.co/functions/v1/line-inbox-drain',
  headers:=jsonb_build_object('Content-Type','application/json',
    'X-Cron-Key',(select decrypted_secret from vault.decrypted_secrets where name='catalog_line_cron_token')),
  body:='{}'::jsonb,
  timeout_milliseconds:=45000
 );
$job$);
