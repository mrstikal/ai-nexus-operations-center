-- F51 admin failure inspection and safe retry. The API role may read the
-- durable inbox to explain whether a dead letter is retryable, but it cannot
-- insert, delete or rewrite delivery state. The worker remains the owner of
-- nexus.event_inbox. A narrow SECURITY DEFINER function resets exactly one
-- consumer/event delivery from dead to pending; it never creates or edits an
-- event envelope, approves anything or marks an unknown command succeeded.

GRANT SELECT ON nexus.event_inbox TO nexus_api;

CREATE OR REPLACE FUNCTION nexus.f51_retry_dead_inbox(
  p_inbox_id uuid,
  p_consumer_name text,
  p_event_id uuid
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = nexus, pg_temp
AS $$
BEGIN
  UPDATE nexus.event_inbox
  SET dispatch_state = 'pending',
      attempt_count = 0,
      next_attempt_at = clock_timestamp(),
      updated_at = clock_timestamp()
  WHERE id = p_inbox_id
    AND consumer_name = p_consumer_name
    AND event_id = p_event_id
    AND dispatch_state = 'dead';
  RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION nexus.f51_retry_dead_inbox(uuid, text, uuid) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION nexus.f51_retry_dead_inbox(uuid, text, uuid) TO nexus_api;
