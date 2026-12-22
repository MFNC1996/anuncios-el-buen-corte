const express = require('express');
const db = require('../db');
const { asyncRoute } = require('../async-route');

const router = express.Router();

// Open-Meteo: sin API key ni cuenta que pedirle al dueño del local — solo
// escribe el nombre de su ciudad en el panel. La geocodificación (nombre de
// ciudad -> latitud/longitud) y el pronóstico actual son dos servicios
// separados de la misma gente.
const GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search';
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';

// No tiene sentido pedirle el clima a Open-Meteo en cada ratito que una TV
// pregunta /api/weather (puede haber varias pantallas, cada una
// reconsultando cada rato) — se cachea en memoria por ciudad, y el
// reproductor de todas formas solo necesita un emoji que cambia unas pocas
// veces al día.
const CACHE_TTL_MS = 30 * 60 * 1000;
const cache = { city: null, data: null, fetchedAt: 0 };

// Códigos WMO que devuelve Open-Meteo -> un emoji simple. "is_day" (que
// viene en la misma respuesta) distingue sol/luna para los códigos
// despejado/parcialmente nublado — de noche no tendría sentido mostrar un
// sol.
function emojiFor(code, isDay) {
  if (code === 0) return isDay ? '☀️' : '🌙';
  if (code === 1 || code === 2) return isDay ? '🌤️' : '☁️';
  if (code === 3) return '☁️';
  if (code === 45 || code === 48) return '🌫️';
  if ([51, 53, 55, 56, 57, 80, 81, 82].includes(code)) return '🌦️';
  if ([61, 63, 65, 66, 67].includes(code)) return '🌧️';
  if ([71, 73, 75, 77, 85, 86].includes(code)) return '🌨️';
  if ([95, 96, 99].includes(code)) return '⛈️';
  return '🌡️';
}

async function geocode(city) {
  const url = `${GEOCODE_URL}?name=${encodeURIComponent(city)}&count=1&language=es&format=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`geocode respondió ${res.status}`);
  const data = await res.json();
  const place = data.results && data.results[0];
  if (!place) throw new Error('no se encontró esa ciudad');
  return { lat: place.latitude, lon: place.longitude, name: place.name };
}

async function fetchWeather(city) {
  const { lat, lon, name } = await geocode(city);
  const url = `${FORECAST_URL}?latitude=${lat}&longitude=${lon}&current_weather=true`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`forecast respondió ${res.status}`);
  const data = await res.json();
  const current = data.current_weather;
  if (!current) throw new Error('respuesta sin current_weather');
  return {
    enabled: true,
    emoji: emojiFor(current.weathercode, current.is_day === 1),
    tempC: Math.round(current.temperature),
    cityResolved: name,
  };
}

router.get('/', asyncRoute(async (req, res) => {
  const row = db.prepare('SELECT weather_city FROM business_info WHERE id = 1').get();
  const city = (row && row.weather_city || '').trim();
  if (!city) return res.json({ enabled: false });

  const fresh = cache.city === city && Date.now() - cache.fetchedAt < CACHE_TTL_MS;
  if (fresh) return res.json(cache.data);

  try {
    const data = await fetchWeather(city);
    cache.city = city;
    cache.data = data;
    cache.fetchedAt = Date.now();
    res.json(data);
  } catch (err) {
    // Sin internet un rato, Open-Meteo caído, la ciudad escrita no existe,
    // lo que sea — nunca es motivo para que el reloj deje de mostrarse. Si
    // hay un valor viejo de la MISMA ciudad, mejor mostrar ese (aunque esté
    // desactualizado) que nada; si no hay nada aún, simplemente no se
    // muestra el emoji esta vez.
    if (cache.city === city && cache.data) return res.json(cache.data);
    res.json({ enabled: true, error: err.message });
  }
}));

module.exports = router;
