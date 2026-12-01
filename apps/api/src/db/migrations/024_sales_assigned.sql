-- 024_sales_assigned.sql
-- Adds per-user Sales trip assignment to school_details.
--
-- Replaces the deployment-only authorization model (any authenticated Sales user
-- at a portal could reach the deployed trip) with a many-to-many model: each trip
-- explicitly lists the Sales accounts assigned to it.
--
-- A Sales user may be assigned to multiple trips; a trip may have multiple Sales
-- users. Authorization requires BOTH the Sales role AND explicit assignment, enforced
-- in a single query that also checks the portal deployment gate when applicable.
--
-- sales_assigned stores staff_users.id UUIDs (the legacy staff identity table).
-- Phase 4 will update these values to login_details.id once staff are migrated.
-- Authorization remains safe even with stale entries: a deleted or disabled staff
-- account cannot produce a valid session, so its id never appears in actor.id.
--
-- Rollback: ALTER TABLE school_details DROP COLUMN sales_assigned;

ALTER TABLE school_details
    ADD COLUMN sales_assigned uuid[] NOT NULL DEFAULT '{}';

-- GIN index supports: WHERE $login_id = ANY(sales_assigned)
CREATE INDEX school_details_sales_assigned_gin
    ON school_details USING GIN (sales_assigned);

COMMENT ON COLUMN school_details.sales_assigned IS
    'staff_users.id (pre-Phase-4) or login_details.id (post-Phase-4) values assigned to this trip. A sales user may appear in multiple trips; a trip may have multiple sales users. Authorization checks actor.id = ANY(sales_assigned).';
