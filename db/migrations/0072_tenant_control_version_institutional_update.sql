-- AP-05-05: permitir que la ruta tenant-scoped versione sus cambios institucionales.
-- Solo se concede la columna técnica de concurrencia; status y demás campos operativos
-- siguen reservados a las capacidades del plano global de plataforma.
GRANT UPDATE (control_version) ON tenants TO app_rw;

COMMENT ON COLUMN tenants.control_version IS
  'Versión optimista para cambios administrativos institucionales y de plataforma; app_rw solo puede incrementarla junto con campos institucionales delegados.';
