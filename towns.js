'use strict';
/**
 * Pobles addicionals que serveix aquest mateix contenidor, cadascun sota el seu camí (p. ex. /reisorient).
 * La Roca del Vallès no és aquí: és la instància principal (/tracker) i funciona exactament com sempre.
 *
 * Cada poble corre en un procés fill de server.js amb la seva carpeta de dades (DATA_PATH/<id>): posicions, configuració,
 * filtre GPS i estadístiques no es barregen mai amb les d'un altre poble, encara que els mòbils es diguin igual (Melcior…).
 *
 * parade: true → tots els reis fan el mateix recorregut (routes[0]) fins a `destination`, en lloc d'una ruta per rei.
 */
module.exports = {
    vilafranca: {
        id: 'vilafranca',
        base: '/reisorient',
        name: 'Vilafranca del Penedès',
        title: 'Cavalcada de Reis · Vilafranca del Penedès',
        description: 'Mira on són els Reis i quant falta perquè arribin.',
        // Targeta de compartir (WhatsApp, xarxes): calen adreces absolutes. Si es canvia la imatge, puja el ?v= perquè no en surti la vella.
        url: 'https://mountainsolutions.es/reisorient/',
        image: { file: 'share/vilafranca.jpg?v=1', width: 1200, height: 630, alt: "Mapa de Vilafranca amb els tres Reis de camí a l'Ajuntament" },
        parade: true,
        destination: 'Ajuntament',
        center: [41.3455, 1.6944],
        zoom: 16,
        // Ritme previst mentre no hi ha prou GPS: 1,9 km entre les 18 h i les 19.30 h (horari d'altres anys) ≈ 0,36 m/s
        speedMps: 0.36,
        // Mode automàtic: directe dins d'aquest interval (hora de Madrid, "MM-DDTHH"), simulació la resta de l'any
        event: { from: '01-05T00', to: '01-06T12', label: '5 de gener' },
        kings: [
            { id: 'Melcior', name: 'Rei Melcior', color: '#d4a017', icon: 'crown' },
            { id: 'Gaspar', name: 'Rei Gaspar', color: '#ab2330', icon: 'crown' },
            { id: 'Baltasar', name: 'Rei Baltasar', color: '#228b22', icon: 'crown' },
        ],
        routes: [
            { id: 'recorregut', name: 'Recorregut', color: '#6b1d3a', tracker: null, seed: 'ruta_vilafranca.geojson' },
        ],
    },
};
