const utils = require('@iobroker/adapter-core'); // Get common adapter utils
const axios = require('axios').default;
const https = require('node:https');
// Some printers (e.g. ET-5150) redirect http to https and use a self-signed certificate.
// Certificate verification is only switched off for such a printer, and only after a request failed with a
// certificate error. It is safe here, because the adapter only reads the status pages of the printer in the
// local network (configured IP) and sends no credentials. All other printers keep the unchanged request.
const insecureClient = axios.create({ httpsAgent: new https.Agent({ rejectUnauthorized: false }) });
const certificateErrors = [
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID',
];
let selfSignedCertificate = false;
let callReadPrinter;
let ip = '';
const baselevel = 50; // bedeutet: in der Webseite wird ein Balken von 100% Höhe 50px hoch gezeichnet.
// Also entspricht ein gezeigtes Tintenlevel von 25 (px) dann 50% und eines von 10 (px) dann 20%
let sync = 10;
let isUnloaded = false;
let adapter;

function startAdapter(options) {
    options = options || {};
    Object.assign(options, {
        name: 'epson_ecotank_et_2750',
        useFormatDate: true,
        unload: function (callback) {
            try {
                stopReadPrinter();
                isUnloaded = true;
                callback();
            } catch {
                callback();
            }
        },
        ready: function () {
            readSettings();
            main();
            adapter.setState('info.connection', false, true);
        },
    });
    adapter = new utils.Adapter(options);
    return adapter;
}

const ink = {
    cyan: {
        state: 'cyan',
        name: 'Cyan',
        inklvl_rx: "IMAGE\\/Ink_C\\.PNG\\' height=\\'([0-9]{1,2})\\'",
        cartridge_rx:
            '\\(C\\)&nbsp;\\:<\\/span><\\/dt><dd class=\\"value clearfix\\"><div class=\\"preserve-white-space\\">([a-zA-Z0-9\\/]*)<\\/div>',
    },
    yellow: {
        state: 'yellow',
        name: 'Yellow',
        inklvl_rx: "IMAGE\\/Ink_Y\\.PNG\\' height=\\'([0-9]{1,2})\\'",
        cartridge_rx:
            '\\(Y\\)&nbsp;\\:<\\/span><\\/dt><dd class="value clearfix\\"><div class=\\"preserve-white-space\\">([a-zA-Z0-9\\/]*)<\\/div>',
    },
    black: {
        state: 'black',
        name: 'Black',
        inklvl_rx: "IMAGE\\/Ink_K\\.PNG\\' height=\\'([0-9]{1,2})\\'",
        cartridge_rx:
            '\\(BK\\)&nbsp;\\:<\\/span><\\/dt><dd class=\\"value clearfix\\"><div class=\\"preserve-white-space\\">([a-zA-Z0-9\\/]*)<\\/div>',
    },
    magenta: {
        state: 'magenta',
        name: 'Magenta',
        inklvl_rx: "IMAGE\\/Ink_M\\.PNG\\' height=\\'([0-9]{1,2})\\'",
        cartridge_rx:
            '\\(M\\)&nbsp;\\:<\\/span><\\/dt><dd class=\\"value clearfix\\"><div class=\\"preserve-white-space\\">([a-zA-Z0-9\\/]*)<\\/div>',
    },
};

// fill level of the maintenance box (e.g. ET-5150), only created if the printer shows it
const waste_rx = "IMAGE\\/Ink_Waste\\.PNG\\' height=\\'([0-9]{1,2})\\'";

// additional page counters on INFO_MENTINFO (e.g. ET-5150), only created if the printer shows them
// labels in German and English, as shown by the printer's web interface
const counters = [
    {
        state: 'bw_pages',
        name: 'Total black and white pages',
        labels: ['Gesamtanzahl S&amp;W-Seiten', 'Total Number of B&amp;W Pages'],
    },
    {
        state: 'color_pages',
        name: 'Total color pages',
        labels: ['Gesamtanzahl Farbe-Seiten', 'Total Number of Color Pages'],
    },
    {
        state: 'duplex_pages',
        name: 'Total 2-sided pages',
        labels: ['Gesamtanzahl 2-seitige Druckseiten', 'Total Number of 2-Sided Printing Pages'],
    },
    {
        state: 'simplex_pages',
        name: 'Total 1-sided pages',
        labels: ['Gesamtanzahl 1-seitige Druckseiten', 'Total Number of 1-Sided Printing Pages'],
    },
    { state: 'bw_copy', name: 'Black and white copies', labels: ['S&amp;W-Kopie', 'B&amp;W Copy'] },
    { state: 'color_copy', name: 'Color copies', labels: ['Farbe-Kopie', 'Color Copy'] },
    { state: 'bw_fax', name: 'Black and white fax', labels: ['S&amp;W-Fax', 'B&amp;W Fax'] },
    { state: 'color_fax', name: 'Color fax', labels: ['Farbe-Fax', 'Color Fax'] },
    { state: 'bw_scan', name: 'Black and white scans', labels: ['S&amp;W-Scan', 'B&amp;W Scan'] },
    { state: 'color_scan', name: 'Color scans', labels: ['Farbe-Scan', 'Color Scan'] },
    {
        state: 'bw_print_computer',
        name: 'Black and white prints from computer or mobile device',
        labels: ['S&amp;W-Druck vom Computer oder Mobilgerät', 'B&amp;W Print from Computer or Mobile Device'],
    },
    {
        state: 'color_print_computer',
        name: 'Color prints from computer or mobile device',
        labels: ['Farbe-Druck vom Computer oder Mobilgerät', 'Color Print from Computer or Mobile Device'],
    },
    {
        state: 'bw_print_other',
        name: 'Black and white prints from memory device or other functions',
        // the printer sends these two labels without &amp; (the English one with a plain &)
        labels: [
            'S/W-Druck von Speichergerät oder Andere Funktionen',
            'B&W Print from Memory Device or Other Functions',
        ],
    },
    {
        state: 'color_print_other',
        name: 'Color prints from memory device or other functions',
        labels: [
            'Farbdruck von Speichergerät oder Andere Funktionen',
            'Color Print from Memory Device or Other Functions',
        ],
    },
    {
        state: 'escpr_pages',
        name: 'Pages printed with ESC/P-R',
        labels: ['Von ESC/P-R gedruckt', 'Printed from ESC/P-R'],
    },
    { state: 'pcl_pages', name: 'Pages printed with PCL', labels: ['Von PCL gedruckt', 'Printed from PCL'] },
    {
        state: 'postscript_pdf_pages',
        name: 'Pages printed with PostScript and PDF',
        labels: ['In PostScript und PDF gedruckt', 'Printed in PostScript and PDF'],
    },
    {
        state: 'escpage_pages',
        name: 'Pages printed with ESC/Page',
        labels: ['Gedruckt von ESC/Seite', 'Printed from ESC/Page'],
    },
    { state: 'other_language_pages', name: 'Pages printed with other languages', labels: ['Sonstiges', 'Other'] },
];

function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

async function getPage(link) {
    if (!selfSignedCertificate) {
        try {
            return await axios.get(link);
        } catch (err) {
            if (!certificateErrors.includes(err.code)) {
                throw err;
            }
            selfSignedCertificate = true;
            adapter.log.info(
                `Printer uses a certificate that cannot be verified (${err.code}), reading it without verification`,
            );
        }
    }
    return insecureClient.get(link);
}

function readSettings() {
    //check if IP is entered in settings

    if (!adapter.config.printerip) {
        adapter.log.warn('No IP adress of printer set up. Adapter will be stopped.');
    } else {
        // ip entered
        ip =
            adapter.config.printerport.length > 0
                ? `${adapter.config.printerip}:${adapter.config.printerport}`
                : adapter.config.printerip; // if port is set then ip+port else ip only
        adapter.log.debug(`IP: ${ip}`);

        //check if sync time is entered in settings
        sync = !adapter.config.synctime ? 10 : parseInt(adapter.config.synctime, 10);
        adapter.log.debug(`ioBroker reads printer every ${sync} minutes`);
    } // end ip entered
}

async function readPrinterStatus() {
    // Check if unload triggerted
    if (isUnloaded) {
        return;
    }

    const link = `http://${ip}/PRESENTATION/ADVANCED/INFO_PRTINFO/TOP`;

    const resp = await getPage(link);
    if (resp.status === 200) {
        adapter.setState('info.ip', {
            val: ip,
            ack: true,
        });

        let match, rx;
        // MAC ADRESSE EINLESEN
        rx = new RegExp(
            /(?:MAC-Adresse|Printer Name|Adresse MAC Wi-Fi\/R.seau|Indirizzo MAC Wi-Fi\/rete|Dirección MAC de Wi-Fi\/Red|Endereço MAC de Wi-Fi\/Rede)&nbsp;:<\/span><\/dt><dd class="value clearfix"><div class="preserve-white-space">([a-zA-Z0-9:]*)<\/div>/g,
        );
        let mac_string;
        while ((match = rx.exec(resp.data)) != null) {
            mac_string = match[1];
        }
        adapter.log.debug(`mac_string: ${mac_string}`);
        adapter.setState('info.mac', { val: mac_string, ack: true });

        // read firmware version
        rx = new RegExp(
            /(?:Firmware|Firmware-Version)&nbsp;:<\/span><\/dt><dd class="value clearfix"><div class="preserve-white-space">([a-zA-Z0-9 äöüÄÖÜ.-]*)<\/div>/g,
        );
        let firmware_string;
        while ((match = rx.exec(resp.data)) != null) {
            firmware_string = match[1];
        }
        adapter.log.debug(`firmware_string: ${firmware_string}`);
        adapter.setState('info.firmware', { val: firmware_string, ack: true });

        // read serial number
        rx = new RegExp(
            /(?:Seriennummer|Serial Number|Numéro de série|Numero di serie|Número de serie|Número de série)&nbsp;:<\/span><\/dt><dd class="value clearfix"><div class="preserve-white-space">([a-zA-Z0-9]*)<\/div>/g,
        );
        let serial_string;
        while ((match = rx.exec(resp.data)) != null) {
            serial_string = match[1];
        }
        adapter.log.debug(`serial_string: ${serial_string}`);
        adapter.setState('info.serial', { val: serial_string, ack: true });

        for (const i in ink) {
            await adapter.setObjectNotExists(`inks.${ink[i].state}`, {
                type: 'state',
                common: {
                    role: 'level.volume',
                    name: `Level of ${ink[i].name}`,
                    desc: `Level of ${ink[i].name}`,
                    type: 'number',
                    unit: '%',
                    read: true,
                    write: false,
                },
                native: {},
            });

            // read levels
            rx = new RegExp(ink[i].inklvl_rx, 'g');
            let level_string;
            while ((match = rx.exec(resp.data)) != null) {
                level_string = match[1];
            }
            adapter.log.debug(`${ink[i].name} Levelstring: ${level_string}px`);
            const level = (parseInt(level_string, 10) * 100) / baselevel;
            adapter.setState(`inks.${ink[i].state}`, { val: level, ack: true });
            adapter.log.debug(`${ink[i].name} Level: ${level}%`);
        } // end for

        // read maintenance box
        rx = new RegExp(waste_rx, 'g');
        let waste_string;
        while ((match = rx.exec(resp.data)) != null) {
            waste_string = match[1];
        }
        if (waste_string !== undefined) {
            await adapter.setObjectNotExists('inks.waste', {
                type: 'state',
                common: {
                    role: 'level',
                    name: 'Fill level of maintenance box',
                    desc: 'Fill level of maintenance box',
                    type: 'number',
                    unit: '%',
                    read: true,
                    write: false,
                },
                native: {},
            });
            const waste = (parseInt(waste_string, 10) * 100) / baselevel;
            adapter.log.debug(`Maintenance box Level: ${waste}%`);
            adapter.setState('inks.waste', { val: waste, ack: true });
        }

        adapter.log.debug('Channels and states created/read');
    } else {
        adapter.log.warn('Cannot connect to Printer:');
    }
    adapter.log.debug('finished reading printer status data');
}

async function readPrinterNetwork() {
    // Check if unload triggerted
    if (isUnloaded) {
        return;
    }

    const link = `http://${ip}/PRESENTATION/ADVANCED/INFO_NWINFO/TOP`;

    const resp = await getPage(link);
    if (resp.status === 200) {
        adapter.setState('info.ip', {
            val: ip,
            ack: true,
        });

        let match, rx, name_string, model_string;
        // NAME EINLESEN
        rx = new RegExp(
            /(?:Gerätename|Druckername)&nbsp;:<\/span><\/dt><dd class="value clearfix"><div class="preserve-white-space">([a-zA-Z0-9 äöüÄÖÜ-]*)<\/div>/g,
        );
        while ((match = rx.exec(resp.data)) != null) {
            name_string = match[1];
        }
        adapter.log.debug(`name_string: ${name_string}`);
        adapter.setState('info.name', { val: name_string, ack: true });

        // MODELL EINLESEN
        rx = new RegExp(/<title>([a-zA-Z0-9 äöüÄÖÜ-]*)<\/title>/g);
        while ((match = rx.exec(resp.data)) != null) {
            model_string = match[1];
        }
        adapter.log.debug(`model_string: ${model_string}`);
        adapter.setState('info.model', { val: model_string, ack: true });

        adapter.log.debug('Channels and states created/read');
    } else {
        adapter.log.warn('Cannot connect to Printer');
    }
    adapter.log.debug('finished reading printer network data');
}

async function readPrinterMaintenance() {
    // Check if unload triggerted
    if (isUnloaded) {
        return;
    }

    const link = `http://${ip}/PRESENTATION/ADVANCED/INFO_MENTINFO/TOP`;

    const resp = await getPage(link);
    if (resp.status === 200) {
        adapter.setState('info.ip', {
            val: ip,
            ack: true,
        });

        let match, rx, first_print_string, printed_pages_string;
        // ERSTDRUCKDATUM EINLESEN
        rx = new RegExp(
            /(?:Erstdruckdatum|First Printing Date|Date de première impression|Data prima stampa|Primera fecha de impresión|Data da primeira impressão)&nbsp;:<\/span><\/dt><dd class="value clearfix"><div class="preserve-white-space">((\d\d-\d\d-\d\d\d\d)|(\d\d\d\d-\d\d-\d\d))<\/div>/g,
        );
        while ((match = rx.exec(resp.data)) != null) {
            first_print_string = match[1];
        }
        adapter.log.debug(`first_print_string: ${first_print_string}`);
        adapter.setState('info.first_print_date', { val: first_print_string, ack: true });

        // GESAMTZAHL SEITEN
        rx = new RegExp(
            /(?:Gesamtanzahl Seiten)&nbsp;:<\/span><\/dt><dd class="value clearfix"><div class="preserve-white-space">(\d*)<\/div>/g,
        );
        while ((match = rx.exec(resp.data)) != null) {
            printed_pages_string = match[1];
        }
        adapter.log.debug(`printed_pages_string: ${printed_pages_string}`);
        const page_count = parseInt(printed_pages_string, 10);
        adapter.log.debug(`page_count: ${page_count}`);
        adapter.setState('info.page_count', { val: page_count, ack: true });

        // ADDITIONAL PAGE COUNTERS
        for (const counter of counters) {
            rx = new RegExp(
                `(?:${counter.labels.map(escapeRegExp).join('|')})&nbsp;:<\\/span><\\/dt><dd class="value clearfix"><div class="preserve-white-space">(\\d+)<\\/div>`,
                'g',
            );
            let counter_string;
            while ((match = rx.exec(resp.data)) != null) {
                counter_string = match[1];
            }
            if (counter_string === undefined) {
                continue;
            }
            await adapter.setObjectNotExists('counters', {
                type: 'channel',
                common: { name: 'Page counters' },
                native: {},
            });
            await adapter.setObjectNotExists(`counters.${counter.state}`, {
                type: 'state',
                common: {
                    role: 'value',
                    name: counter.name,
                    desc: counter.name,
                    type: 'number',
                    read: true,
                    write: false,
                },
                native: {},
            });
            const counter_value = parseInt(counter_string, 10);
            adapter.log.debug(`${counter.state}: ${counter_value}`);
            adapter.setState(`counters.${counter.state}`, { val: counter_value, ack: true });
        }

        adapter.log.debug('Channels and states created/read');
    } else {
        adapter.log.warn('Cannot connect to Printer');
    }
    adapter.log.debug('finished reading printer maintenance data');
}

function stopReadPrinter() {
    clearTimeout(callReadPrinter);
    adapter.setState('info.connection', false, true);
    adapter.log.info('Epson EcoTank ET-2750 adapter stopped');
}

async function main() {
    // Check if unload triggerted
    if (isUnloaded) {
        return;
    }

    try {
        adapter.log.debug('Request printer stats...');
        await readPrinterNetwork();
        await readPrinterStatus();
        await readPrinterMaintenance();
        adapter.setState('info.connection', true, true);
    } catch (err) {
        if (err.message.includes('EHOSTUNREACH') || err.message.includes('ETIMEDOUT')) {
            adapter.log.debug(`Printer offline, next try in ${sync} minutes...`);
        } else {
            adapter.log.error(JSON.stringify(err));
        }
        adapter.setState('info.connection', false, true);
    }
    callReadPrinter = setTimeout(main, sync * 1000 * 60);
}

// If started as allInOne/compact mode => return function to create instance
if (module && module.parent) {
    module.exports = startAdapter;
} else {
    // or start the instance directly
    startAdapter();
}
