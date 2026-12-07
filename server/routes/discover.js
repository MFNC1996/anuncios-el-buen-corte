const express = require('express');
const { detectServerIp } = require('../network-info');

const router = express.Router();

// Endpoint liviano para que las apps de las TVs (Tizen y Android) se
// reubiquen solas cuando un corte de luz les cambia la IP al PC del
// servidor: en vez de pedirle a alguien que vuelva a buscar la TV y
// reinstalar, el bootstrapper de cada app prueba la última IP conocida y,
// si no responde, barre el resto de la subred buscando a alguien que
// conteste exactamente esto (ver tizen-app/index.html y
// android-app/src/.../MainActivity.java). A propósito separado de
// /api/server-info (que genera un QR en cada llamada): un barrido prueba
// hasta 254 direcciones, y no tiene sentido generar 254 QRs para eso.
//
// Con CORS abierto: a diferencia del resto de la API (que solo la
// consume el propio panel/reproductor, mismo origen), este lo llama el
// bootstrapper de la TV desde un origen distinto (el paquete instalado,
// no una página servida por este mismo server) — sin el header no podría
// leer la respuesta para confirmar que sí es este servidor.
router.get('/', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.json({ app: 'ebcorte-cartelera', ip: detectServerIp() });
});

module.exports = router;
