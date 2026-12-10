import {importFiles, normalize, prepare, summarize} from './engine.mjs';

let dataset;
let dates = new Map();

function use(data, demo=false) {
  dataset = {...prepare(data), demo};
  dates = new Map();
  const {tracks,events,report} = dataset;
  return {demo, report, plays:events.length,
    missingUri:tracks.filter(item => !item.uri).length,
    missingArtist:tracks.filter(item => !item.artist).length,
    missingTitle:tracks.filter(item => !item.title).length,
    missingTimePlayed:events.filter(item => item.ms === null).length};
}

function storage(mode, run) {
  return new Promise((resolve,reject) => {
    const open = indexedDB.open('quiet-frequency', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('history');
    open.onerror = () => reject(Error('This browser has blocked local storage.'));
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('history',mode);
      const request = run(tx.objectStore('history'));
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onabort = tx.onerror = () => { db.close(); reject(Error('The browser could not update local storage.')); };
    };
  });
}

const examples = [
  ['Night Signal', 'Glass Relay', 27], ['Signal in the Static', 'Glass Relay', 19], ['Violet Circuit', 'Glass Relay', 13],
  ['Static Signal', 'Violet Switch', 19], ['Night Circuit', 'Violet Switch', 13], ['Night Signal Reprise', 'North Voltage', 12],
  ['Soft Focus', 'Paper Cinema', 23], ['Soft Bloom', 'Paper Cinema', 16], ['Bloom in Soft Light', 'June Atlas', 24],
  ['Porcelain Bloom', 'June Atlas', 10], ['Soft Focus at Dawn', 'Velvet Acres', 12], ['Bloom Focus', 'Velvet Acres', 9],
  ['Saltwater Tide', 'Low Harbour', 19], ['Saltwater Moon', 'Low Harbour', 14], ['Moon Tide', 'Moth Beach', 18],
  ['Tide Hollow', 'Moth Beach', 11], ['Saltwater Moonrise', 'Aster Shoal', 10], ['Hollow Tide', 'Aster Shoal', 7],
  ['Neon Engine', 'Transit Choir', 27], ['Neon Passenger', 'Transit Choir', 19], ['Neon Engine Prayer', 'Night Loom', 16],
  ['Engine Hymn', 'Night Loom', 11], ['Passenger Lights', 'North Voltage', 10], ['Neon Lines', 'Paper Cinema', 8],
  ['Open Windows', 'Fern Union', 12], ['Orbiting the Windows', 'Fern Union', 10], ['Orbiting Bells', 'Copper Hour', 11],
  ['Open Air Waltz', 'Copper Hour', 9], ['Bells Over Albion', 'June Atlas', 13], ['Blue Hour', 'Static Knife', 14],
  ['Hour of Glass', 'Static Knife', 9], ['Warm Machines', 'Night Loom', 10], ['Low Light', 'Velvet Acres', 16],
  ['Smoke in the Morning', 'Glass Relay', 8], ['Honey Haze', 'Aster Shoal', 11], ['Losing Altitude', 'High Fiction', 10],
  ['Rust Garden', 'High Fiction', 9], ['Cartwheel', 'Fern Union', 9], ['Bad Weather', 'Moth Beach', 9],
  ['Silver Drapes', 'Copper Hour', 10], ['Rain in June', 'June Atlas', 9], ['Haze Hotel', 'Night Loom', 11]
];
function exampleData() {
  return normalize([{name:'Fictional listening history',data:examples.flatMap(([title,artist,count],j) =>
    Array.from({length:count}, (_,i) => {
      const month = (i*5+j*3+Math.floor(i/4))%12;
      const day = 1+(i*17+j*11)%28;
      const hours = j<6 || j>=18 && j<24 ? [5,6,7,4,2,3,23,22] : [16,17,18,19,20,22,1,3];
      return {ts:new Date(Date.UTC(2025,month,day,hours[(i+j*3)%hours.length],(i*7+j*13)%60)).toISOString(),
        ms_played:i%13 === 2 ? 10000+i*343 : 110000+(i*7919+j*2137)%160000,
        master_metadata_track_name:title, master_metadata_album_artist_name:artist,
        master_metadata_album_name:['After Hours','Magnetic Fields','Hinterland','Slow Rotation'][Math.floor(j/6)%4]};
    }))}]);
}

self.onmessage = async ({data:{id, action, payload}}) => {
  try {
    let result;
    switch(action) {
      case 'import': result = use(await importFiles(payload)); break;
      case 'demo': result = use(exampleData(),true); break;
      case 'restore': {
        const saved = await storage('readonly', store => store.get('current'));
        result = saved ? use(saved) : null;
        break;
      }
      case 'remember': {
        if (!dataset || dataset.demo) throw Error('Import your own history before saving.');
        const {tracks,events,report} = dataset;
        await storage('readwrite', store => store.put({tracks,events,report},'current'));
        result = true;
        break;
      }
      case 'forget': await storage('readwrite', store => store.delete('current')); result = true; break;
      case 'unload': dataset = null; dates = new Map(); result = true; break;
      case 'analyze': result = summarize(dataset,payload,dates); break;
      default: throw Error('Unknown data operation.');
    }
    self.postMessage({id,result});
  } catch (error) {
    self.postMessage({id,error:error.message || 'The request could not be completed.'});
  }
};
