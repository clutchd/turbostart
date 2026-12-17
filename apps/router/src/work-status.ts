export const T3_BUSY_SQL = `SELECT 1 WHERE
  EXISTS (SELECT 1 FROM orchestration_v2_projection_runs WHERE status IN ('preparing','starting','running'))
  OR EXISTS (
    SELECT 1 FROM orchestration_v2_projection_threads AS t,
      json_each(CASE WHEN json_valid(t.payload_json) THEN t.payload_json ELSE '{}' END, '$.pullRequests') AS pr
    WHERE t.deleted_at IS NULL AND t.archived_at IS NULL AND pr.type='object'
      AND json_type(pr.value,'$.watch')='object'
      AND json_extract(pr.value,'$.source') IS NOT 'stack-dismissed'
      AND IFNULL(json_extract(pr.value,'$.watch.checksPending'),1)=1
  )
  OR EXISTS (SELECT 1 FROM workflow_runs WHERE ended_at IS NULL AND status IN ('running','starting','queued'))
  OR EXISTS (SELECT 1 FROM scheduled_tasks WHERE last_run_status='running')
  OR EXISTS (SELECT 1 FROM scheduled_task_webhook_pending WHERE state IN ('dispatching','running'))`;
