# Mis Horas

Agenda de turnos de trabajo con calendario mensual, resumen de horas y $ por mes, estadísticas del año
y un asistente al que se le habla (voz o texto) para consultar, agendar, mover y borrar turnos.

- **App**: `index.html` (un solo archivo, sin compilar). Funciona en PC y celular; se puede instalar
  en la pantalla de inicio ("Agregar a pantalla de inicio").
- **Datos**: Supabase, proyecto `mis-horas`. Tablas `shifts` y `rates` con seguridad por usuario
  (`supabase/schema.sql`): cada cuenta ve solo lo suyo. La clave del archivo es la pública.
- **Asistente**: Edge Function `asistente` (`supabase/functions/asistente/index.ts`) que usa la API de
  Claude. Necesita el secreto `ANTHROPIC_API_KEY` en Supabase → Edge Functions → Secrets.
- **Publicación**: GitHub Pages desde la rama `main`.

Probar en local: `python -m http.server 5500` y abrir http://localhost:5500.
