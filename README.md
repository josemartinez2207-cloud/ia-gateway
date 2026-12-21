# IA Gateway

Chat web que usa varias IAs con capa gratuita y **pasa solo a la siguiente cuando una se queda sin cuota**.

## Uso rápido

1. Instala Node 18 o superior (no hay que instalar paquetes).
2. Copia `.env.example` como `.env` y pega las keys que tengas:
   - Groq: https://console.groq.com
   - Gemini: https://aistudio.google.com
   - Cerebras: https://cloud.cerebras.ai
   - OpenRouter: https://openrouter.ai
   - Mistral: https://console.mistral.ai
3. Ejecuta `node server.js` y abre http://localhost:3000

Las que dejes vacías se saltan. Con una sola key ya funciona; con más, tienes más margen.

## Cómo funciona

- `providers.json` define el orden de prioridad. Con `"model": "auto"` el sitio consulta a cada proveedor qué modelos tiene y elige uno vigente (según `modelPrefer`), así no se rompe cuando retiran un modelo. Cualquier API compatible con OpenAI se agrega con 4 líneas.
- Si un proveedor responde 429 (límite), 402/403 (cuota agotada), 5xx o timeout, se marca en "descanso" y se prueba el siguiente con la misma conversación.
  - 429: 60 s o lo que indique `Retry-After`
  - 402/403/404: 1 hora
  - 401 (key inválida): 6 horas
  - 5xx/timeout: 30 s
- Si todos están agotados, el usuario ve un aviso claro.
- Límite por IP: `MAX_PER_MINUTE` y `MAX_PER_DAY` en `.env`.
- `GET /api/status` muestra el estado de cada proveedor.

## Antes de publicarlo

- Revisa los términos de cada proveedor: varios prohíben compartir una key gratuita entre muchos usuarios.
- Los nombres de modelos y los límites gratuitos cambian; actualiza `providers.json` cuando haga falta.
- Ponlo detrás de HTTPS (por ejemplo con un proxy inverso) y agrega login si será público.
- Los límites por IP viven en memoria y se reinician al reiniciar el servidor.
- Avisa a tus usuarios que en algunos planes gratis los datos pueden usarse para entrenar modelos.
