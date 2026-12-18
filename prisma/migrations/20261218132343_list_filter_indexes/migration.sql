-- CreateIndex
CREATE INDEX "applications_created_at_id_idx" ON "applications"("created_at", "id");

-- CreateIndex
CREATE INDEX "deliveries_endpoint_id_status_created_at_id_idx" ON "deliveries"("endpoint_id", "status", "created_at", "id");

-- CreateIndex
CREATE INDEX "events_application_id_event_type_created_at_id_idx" ON "events"("application_id", "event_type", "created_at", "id");
