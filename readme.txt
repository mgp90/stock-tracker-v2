# 📈 PulseFolio — Stock Portfolio Tracker

Aplicación web full-stack para el seguimiento de carteras de inversión y cotizaciones en tiempo real, construida con **JavaScript/HTML** en el frontend y **Cloudflare Workers + KV** como backend serverless.

---

## ✨ Características Principales

- **Gestión de Carteras y Seguimiento:** Registro de posiciones, precios medios de compra, cálculo de rendimiento y lista de seguimiento (*watchlist*).
- **Autenticación Segura:** Sistema de registro e inicio de sesión basado en **Web Crypto API** y tokens de sesión almacenados en **Cloudflare KV**.
- **Arquitectura Serverless Edge:** API REST integrada en el propio Worker (`functions/api/[[route]].js`) con entrega ultrarrápida de archivos estáticos mediante **Cloudflare Workers Assets**.
- **Cuenta Demo Integrada:** Acceso inmediato para pruebas sin necesidad de registro previo.

---

## 🛠️ Stack Tecnológico

- **Frontend:** HTML5, CSS3, Vanilla JavaScript (`public/`).
- **Backend / Runtime:** Cloudflare Workers (`worker.js` + `functions/api/[[route]].js`).
- **Base de Datos:** Cloudflare KV (`STOCK_KV`).
- **Despliegue y CI/CD:** GitHub + Wrangler CLI (`wrangler.toml`).
- **Datos de mercado:** Twelve Data (EE. UU.) y EODHD (Japón y Europa) en planes gratuitos, con Yahoo Finance y datos simulados como respaldo.

---

## 📡 Proveedores de Datos de Mercado

| Mercado | 1º | 2º | 3º |
|---|---|---|---|
| EE. UU. (`AAPL`, `BRK.B`) | Twelve Data | Yahoo Finance | Simulado |
| Japón y Europa (`7203.T`, `SAP.DE`, `MC.PA`, `SHEL.L`) | EODHD | Yahoo Finance | Simulado |
| Divisas (USD → EUR/JPY/GBP…) | Twelve Data | Yahoo Finance | Tasas por defecto |

Las claves se configuran como secrets de Wrangler:

```bash
npx wrangler secret put TWELVEDATA_API_KEY
npx wrangler secret put EODHD_API_KEY
```

En local, copia `.dev.vars.example` a `.dev.vars` y rellena las claves. Sin claves la app sigue funcionando con Yahoo y datos simulados. Los límites gratuitos (Twelve Data: 800 créditos/día; EODHD: 20 llamadas/día) se respetan mediante caché en KV y contadores de cuota. `GET /api/health` indica qué proveedores están configurados.

---

## 📂 Estructura del Proyecto

```text
stock-tracker-v2/
├── functions/
│   └── api/
│       └── [[route]].js    # Lógica de endpoints REST, autenticación y consultas KV
├── lib/                    # Utilidades compartidas (criptografía, motor de mercado)
├── public/                 # Archivos estáticos del frontend (HTML, CSS, JS)
├── test/                   # Pruebas unitarias y de integración
├── worker.js               # Punto de entrada principal (enruta /api/* y sirve ASSETS)
├── wrangler.toml           # Configuración de Cloudflare Worker, Assets y KV Binding
└── package.json            # Metadatos y scripts del proyecto