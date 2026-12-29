# Iconestudio Firmas en Render

[Revisar el despliegue en Render](https://render.com/deploy?repo=https://github.com/LuisdaBallest/iconestudio-firmas/tree/render)

Esta plantilla crea dos recursos en Ohio (EE. UU.) sin tocar el Hub. Revisa el coste antes de confirmar. Si ya existe este despliegue, usa su panel para actualizarlo y evita crear una segunda copia.

| Recurso             | Capacidad         | Estimación mensual en USD |
| ------------------- | ----------------- | ------------------------: |
| Servicio web        | 0,5 CPU y 512 MB  |                      7,00 |
| Disco de documentos | 1 GB en /var/data |                      0,25 |
| PostgreSQL 17       | 0,1 CPU y 256 MB  |                      6,00 |
| Disco de PostgreSQL | 1 GB              |                      0,30 |
| **Total base**      |                   |                 **13,55** |

[Tarifas de Render](https://render.com/pricing). Los impuestos, el tráfico adicional, el correo y otros servicios pueden incrementar el total. La plantilla no impone un tope de gasto. Comprueba el importe final y detente si supera tu presupuesto.

## Primer acceso

1. En el enlace de despliegue, elige el espacio de trabajo correcto. Comprueba la rama `render`, la región, ambos discos y el precio. No reutilices la base de datos del Hub.
2. Cuando el servicio esté en estado **Live**, copia el valor de `SETUP_TOKEN` desde **Environment** del servicio web. Úsalo únicamente en la página `/setup` de la URL HTTPS que Render asignó al servicio.
3. Crea tu cuenta de administrador con una contraseña única de al menos 15 caracteres. Indica Iconestudio, el correo de soporte y tus datos. Puedes dejar vacío el remitente hasta verificarlo.
4. En los ajustes de la organización, cierra el registro si solo tú vas a enviar documentos. Los firmantes entran con su enlace personal. Activa la verificación en dos pasos.
5. Guarda una copia segura de `BETTER_AUTH_SECRET` en tu gestor de contraseñas. Regenerarlo puede invalidar el segundo factor y el acceso a las claves del sello. No publiques secretos en GitHub.

## Antes de enviar contratos

- Añade `RESEND_API_KEY` y `EMAIL_FROM` de un dominio verificado en **Environment** y aplica el cambio. También puedes [configurar SMTP](self-hosting.md#send-email-through-smtp). El dominio de Render sirve para la web. Para enviar correos usa un remitente propio autorizado.
- El sitio usa por defecto la URL que asigna Render. Si configuras un dominio propio, añade `APP_URL` con su dirección HTTPS antes de enviar enlaces.
- Envía un PDF de prueba sin datos personales a otra dirección tuya. Ábrelo en una ventana privada, firma, descarga el PDF y comprueba el certificado, la hora y la IP de la auditoría. Confirma que el proxy de entrada de Render sustituye `cf-connecting-ip` y que el documento sigue disponible tras reiniciar el servicio.
- Programa la [limpieza y los recordatorios diarios](self-hosting.md#daily-cleanup) mediante un programador de confianza que llame a `/api/internal/retention` con la cabecera `Authorization: Bearer <CRON_SECRET>`. Para reintentar webhooks usa también `/api/internal/webhooks`. Guarda el secreto en el programador, nunca en la URL. La plantilla no contrata un programador.
- Configura copias de seguridad independientes de PostgreSQL y del directorio `/var/data/storage`. Prueba la restauración. Define la política de conservación y revisa la privacidad y los términos de firma antes de usar datos reales.
- Vigila la memoria al sellar PDF grandes y el espacio libre de ambos discos. Un disco persistente limita el servicio a una instancia y los despliegues pueden interrumpir el acceso unos instantes.

## Actualizaciones

Los despliegues automáticos por cambios de código están desactivados. Revisa las novedades del proyecto original en la rama `render`, haz una copia de seguridad y usa **Manual Deploy** en el servicio. Antes de cada arranque de una versión nueva, Render aplica las migraciones pendientes mediante `npm run db:migrate`. Si cambias la plantilla, revisa también la sincronización del Blueprint en Render.
