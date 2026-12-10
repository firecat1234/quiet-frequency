const trackUri = /^spotify:track:[A-Za-z0-9]{22}$/;
const text = value => typeof value === 'string' ? value.trim() : '';
const nameKey = value => value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
const tuple = (...values) => JSON.stringify(values);
const stop = new Set(('a an and are as at be been but by can could did do does for from had has have how i if in into is it its just la le les let me my no not of on or our out que so than that the their them then there these they this those through to too up us was we were what when where which who why will with would you your un une des de du et en el los las y feat ft featuring remaster remastered remix version edit official track pt vol part').split(' '));
const segmenter = new Intl.Segmenter(undefined, {granularity: 'word'});
const suffix = /\s*(?:[-–—]\s*|[([])(?:\d{4}\s+)?(?:remaster(?:ed)?\b|deluxe\b|radio edit\b|album version\b|bonus track\b|live (?:at|from|in)\b|feat(?:uring)?\.?\s|ft\.?\s).*$/iu;

export function words(value) {
  const normalized = value.normalize('NFKC').toLowerCase();
  const tokens = new Set();
  for (const part of segmenter.segment(normalized)) {
    if (!part.isWordLike || !/\p{L}/u.test(part.segment) || stop.has(part.segment)) continue;
    if (part.segment.length > 1 || /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(part.segment)) tokens.add(part.segment);
  }
  return tokens;
}

function decodeRow(row) {
  if (!row || typeof row !== 'object') return null;
  const extended = 'ts' in row && ['master_metadata_track_name', 'spotify_track_uri', 'episode_name', 'audiobook_title'].some(field => field in row);
  const basic = 'endTime' in row && ['trackName', 'artistName', 'episodeName', 'podcastName', 'audiobookName', 'audiobookTitle', 'chapterName'].some(field => field in row);
  if (!extended && !basic) return null;
  const title = text(extended ? row.master_metadata_track_name : row.trackName);
  const uri = trackUri.test(extended ? row.spotify_track_uri ?? '' : '') ? row.spotify_track_uri : '';
  if (!title && !uri) {
    if (row.episode_name || row.episode_show_name || row.spotify_episode_uri || row.episodeName || row.podcastName || row.audiobook_title || row.audiobook_uri || row.audiobookName || row.audiobookTitle || row.chapterName || row.audiobook_chapter_uri) return {kind:'nonMusic'};
    return {kind:'unidentified'};
  }
  const stamp = text(extended ? row.ts : row.endTime);
  const basicTime = /^\d{4}-\d\d-\d\d \d\d:\d\d(?::\d\d)?$/.test(stamp);
  const time = Date.parse(basicTime ? stamp.replace(' ', 'T') + 'Z' : /(?:Z|[+-]\d\d:\d\d)$/i.test(stamp) ? stamp : '');
  if (!Number.isFinite(time)) return {kind:'invalidTime'};
  const rawMs = extended ? row.ms_played : row.msPlayed;
  const ms = typeof rawMs === 'number' && Number.isFinite(rawMs) && rawMs >= 0 ? rawMs : null;
  return {time, ms, title, artist:text(extended ? row.master_metadata_album_artist_name : row.artistName), album:text(extended ? row.master_metadata_album_name : row.albumName), uri, extended};
}

export function normalize(documents) {
  const report = {files:[], ignoredFiles:[], nonMusic:0, invalidTime:0, unidentified:0, duplicate:0};
  const rows = [];
  const seen = new Map();
  const aliases = new Map();
  for (const {name, data} of documents) {
    if (!Array.isArray(data)) { report.ignoredFiles.push(name); continue; }
    let recognized = 0;
    const occurrences = new Map();
    for (const item of data) {
      const row = decodeRow(item);
      if (!row) continue;
      recognized++;
      if (row.kind) { report[row.kind]++; continue; }
      const label = tuple(nameKey(row.title), nameKey(row.artist));
      if (row.uri && row.title && row.artist) {
        if (!aliases.has(label)) aliases.set(label, new Set());
        aliases.get(label).add(row.uri);
      }
      const key = tuple(row.extended, row.time, row.uri || label, row.ms);
      const occurrence = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, occurrence);
      if (occurrence <= (seen.get(key) ?? 0)) { report.duplicate++; continue; }
      rows.push({...row, label});
    }
    for (const [key, count] of occurrences) seen.set(key, Math.max(count, seen.get(key) ?? 0));
    report[recognized ? 'files' : 'ignoredFiles'].push(name);
  }

  const extendedPlays = new Map();
  const overlapKey = row => tuple(row.label, Math.floor(row.time / 60000), row.ms);
  for (const row of rows) {
    if (row.extended && row.title && row.artist && row.ms !== null) {
      const key = overlapKey(row);
      extendedPlays.set(key, (extendedPlays.get(key) ?? 0) + 1);
    }
  }

  const tracks = [];
  const ids = new Map();
  const events = [];
  rows.sort((a,b) => Number(b.extended) - Number(a.extended));
  for (const row of rows) {
    const alias = aliases.get(row.label);
    if (!row.extended && row.title && row.artist && row.ms !== null) {
      const key = overlapKey(row);
      const matches = extendedPlays.get(key);
      if (matches > 0) { extendedPlays.set(key, matches - 1); report.duplicate++; continue; }
    }
    const uri = row.uri || (alias?.size === 1 ? alias.values().next().value : '');
    const key = uri || tuple(row.label, nameKey(row.album));
    if (!ids.has(key)) {
      ids.set(key, tracks.length);
      tracks.push({title:row.title, artist:row.artist, album:row.album, uri});
    } else {
      const track = tracks[ids.get(key)];
      for (const field of ['title','artist','album']) if (!track[field] && row[field]) track[field] = row[field];
    }
    events.push({id:ids.get(key), time:row.time, ms:row.ms});
  }
  return {tracks, events, report};
}

const memberNames = /^(?:Streaming_History_Audio(?:[_-].*)?|StreamingHistory(?:[_-]?.*)?|Streaming_History(?:[_-]?.*)?)\.json$/i;
const maxBytes = 512 * 1024 * 1024;

async function unzip(file) {
  if (file.size > maxBytes) throw Error('This ZIP exceeds 512 MB. Extract it and import the music JSON files.');
  const buffer = await file.arrayBuffer();
  const view = new DataView(buffer);
  const decoder = new TextDecoder();
  let end = view.byteLength - 22;
  while (end >= Math.max(0, view.byteLength - 65557)
    && (view.getUint32(end, true) !== 0x06054b50 || end + 22 + view.getUint16(end + 20, true) !== view.byteLength)) end--;
  if (end < Math.max(0, view.byteLength - 65557)) throw Error('The ZIP directory could not be read.');
  const count = view.getUint16(end + 10, true);
  let offset = view.getUint32(end + 16, true);
  if (count === 65535 || offset === 0xffffffff || view.getUint32(end + 4, true) !== 0) throw Error('Extract this ZIP and select its listening history JSON files.');
  const entries = [];
  for (let i=0; i<count; i++) {
    if (offset + 46 > end || view.getUint32(offset, true) !== 0x02014b50) throw Error('The ZIP directory is damaged.');
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const size = view.getUint32(offset + 20, true);
    const expanded = view.getUint32(offset + 24, true);
    const len = view.getUint16(offset + 28, true);
    if (offset + 46 + len > end) throw Error('The ZIP directory is damaged.');
    const name = decoder.decode(new Uint8Array(buffer, offset + 46, len)).split('/').pop();
    const local = view.getUint32(offset + 42, true);
    offset += 46 + len + view.getUint16(offset + 30, true) + view.getUint16(offset + 32, true);
    if (memberNames.test(name) && !/podcast|video|audiobook/i.test(name)) entries.push({name, flags, method, size, expanded, local});
  }
  if (!entries.length) throw Error('No Spotify music history JSON files were found inside the ZIP.');
  if (entries.reduce((sum, entry) => sum + entry.expanded, 0) > maxBytes) throw Error('The expanded music history exceeds 512 MB. Import a subset of JSON files.');
  const docs = [];
  for (const entry of entries) {
    const {name, method, flags, expanded, size, local} = entry;
    if (flags & 1 || ![0,8].includes(method)) throw Error('Extract this ZIP and select its listening history JSON files.');
    if (local + 30 > end || view.getUint32(local, true) !== 0x04034b50) throw Error('A ZIP file entry is damaged.');
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (start + size > end) throw Error('A ZIP file entry is damaged.');
    let bytes = new Uint8Array(buffer, start, size);
    if (method === 8) {
      if (!globalThis.DecompressionStream) throw Error('This browser cannot open ZIPs. Extract it and select the history JSON files.');
      const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
      const chunks = [];
      let received = 0;
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          received += chunk.value.length;
          if (received > expanded) throw Error('A ZIP entry exceeds its declared size.');
          chunks.push(chunk.value);
        }
      } finally {
        await reader.cancel();
      }
      bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
    }
    if (bytes.length !== expanded) throw Error('A ZIP entry is incomplete.');
    docs.push({name, data:parseJson(decoder.decode(bytes), name)});
  }
  return docs;
}

function parseJson(content, name) {
  try { return JSON.parse(content.replace(/^\uFEFF/, '')); }
  catch { throw Error(`Could not read ${name} as JSON.`); }
}

export async function importFiles(files) {
  if (files.reduce((sum, file) => sum + file.size, 0) > maxBytes) throw Error('Select at most 512 MB of files per import.');
  const docs = [];
  for (const file of files) {
    if (/\.zip$/i.test(file.name)) docs.push(...await unzip(file));
    else if (/\.json$/i.test(file.name)) docs.push({name:file.name, data:parseJson(await file.text(), file.name)});
  }
  const dataset = normalize(docs);
  if (!dataset.events.length) throw Error('No timestamped music plays were found. Choose a Spotify history ZIP or its music history JSON files.');
  return dataset;
}

export function prepare(dataset) {
  return {...dataset, vocabulary:dataset.tracks.map(track => ({
    title:words(track.title.replace(suffix, '')),
    artist:words(track.artist)
  }))};
}

const number = value => String(value).padStart(2,'0');
function calendar(time, utc) {
  const date = new Date(time);
  return utc
    ? [date.getUTCFullYear(), date.getUTCMonth()+1, date.getUTCDate(), date.getUTCDay(), date.getUTCHours()]
    : [date.getFullYear(), date.getMonth()+1, date.getDate(), date.getDay(), date.getHours()];
}
const empty = () => ({plays:0, ms:0, known:0});
function tally(count, ms) {
  count.plays++;
  if (ms !== null) { count.ms += ms; count.known++; }
}
const grouped = (map, key, create) => {
  if (!map.has(key)) map.set(key, create());
  return map.get(key);
};

export function summarize(dataset, filters={}, cache=new Map()) {
  const key = filters.utc ? 'utc' : 'local';
  if (!cache.has(key)) cache.set(key, dataset.events.map(event => {
    const [year, month, date, weekday, hour] = calendar(event.time, filters.utc);
    const period = `${year}-${number(month)}`;
    return {day:`${period}-${number(date)}`, period, slot:((weekday+6)%7)*24+hour};
  }));
  const dates = cache.get(key);
  const tracks = new Map(), artists = new Map(), months = new Map();
  const heat = Array.from({length:168}, empty);
  const total = {...empty(), first:'', last:''};
  const coverage = {...empty(), first:'', last:''};
  const eligible = new Set();
  for (const [id, track] of dataset.tracks.entries()) {
    if (filters.artist && nameKey(track.artist) !== filters.artist) continue;
    const vocab = dataset.vocabulary[id];
    if (filters.word && !((filters.field !== 'artist' && vocab.title.has(filters.word)) || (filters.field !== 'title' && vocab.artist.has(filters.word)))) continue;
    if (filters.query && !nameKey(`${track.title} ${track.artist} ${track.album}`).includes(nameKey(filters.query))) continue;
    eligible.add(id);
  }

  for (const [i, event] of dataset.events.entries()) {
    const {day, period, slot} = dates[i];
    if (!coverage.first || day < coverage.first) coverage.first = day;
    if (!coverage.last || day > coverage.last) coverage.last = day;
    tally(coverage, event.ms);
    if (!eligible.has(event.id) || (filters.minMs && (event.ms === null || event.ms < filters.minMs))) continue;
    if (filters.from && day < filters.from || filters.to && day > filters.to) continue;
    if (filters.slot !== null && filters.slot !== undefined && filters.slot !== slot) continue;
    const track = dataset.tracks[event.id];
    const artistKey = nameKey(track.artist);
    const trackCount = grouped(tracks,event.id,() => ({id:event.id,...track,artistKey,...empty()}));
    tally(trackCount,event.ms);
    if (artistKey) {
      const artist = grouped(artists,artistKey,() => ({key:artistKey,name:track.artist,tracks:new Set(),...empty()}));
      artist.tracks.add(event.id);
      tally(artist,event.ms);
    }
    tally(grouped(months,period,() => ({period,...empty()})),event.ms);
    tally(heat[slot],event.ms);
    tally(total,event.ms);
    if (!total.first || day < total.first) total.first = day;
    if (!total.last || day > total.last) total.last = day;
  }
  const trackList = [...tracks.values()].sort((a,b) => b.plays-a.plays || b.ms-a.ms || a.title.localeCompare(b.title) || a.id-b.id);
  const artistList = [...artists.values()].map(row => ({...row, tracks:row.tracks.size}))
    .sort((a,b) => b.plays-a.plays || b.ms-a.ms || a.name.localeCompare(b.name));
  return {trackList, artistList, months:[...months.values()].sort((a,b) => a.period.localeCompare(b.period)),
    heat, total, coverage, ...cluster(dataset,trackList,filters.field,filters.metric,filters.minTracks)};
}

function cluster(dataset, tracks, field='both', metric='tracks', minTracks=2) {
  const stats = new Map();
  const byTrack = new Map();
  for (const track of tracks) {
    const {title, artist} = dataset.vocabulary[track.id];
    const tokens = field === 'artist' ? artist : field === 'title' ? title : new Set([...title,...artist]);
    byTrack.set(track.id,tokens);
    for (const term of tokens) {
      const entry = grouped(stats,term,() => ({term, trackIds:[], artists:new Set(), titleTracks:0, artistTracks:0,...empty()}));
      entry.trackIds.push(track.id);
      if (track.artistKey) entry.artists.add(track.artistKey);
      if (title.has(term)) entry.titleTracks++;
      if (artist.has(term)) entry.artistTracks++;
      entry.plays += track.plays;
      entry.ms += track.ms;
      entry.known += track.known;
    }
  }
  function amount(row) {
    if (metric === 'tracks') return row.trackIds.length;
    if (metric === 'artists') return row.artists.size;
    return row[metric];
  }
  const ranked = [...stats.values()].filter(row => row.trackIds.length >= minTracks)
    .sort((a,b) => amount(b)-amount(a) || b.artists.size-a.artists.size || b.trackIds.length-a.trackIds.length || a.term.localeCompare(b.term));
  const terms = ranked.slice(0,100).map(entry => ({...entry, artists:entry.artists.size, tracks:entry.trackIds.length, value:amount(entry)}));
  const positions = new Map(terms.map((row,index) => [row.term,index]));
  const pairs = new Map();
  for (const track of tracks) {
    const positionsOnTrack = [...byTrack.get(track.id)].filter(term => positions.has(term)).map(term => positions.get(term)).sort((a,b) => a-b);
    for (const [i,a] of positionsOnTrack.entries()) {
      for (const b of positionsOnTrack.slice(i+1)) {
        const pairKey = a*100+b;
        pairs.set(pairKey,(pairs.get(pairKey) ?? 0)+1);
      }
    }
  }
  const links = new Map(), order = [];
  for (const [id, shared] of pairs) {
    const a = Math.floor(id/100), b = id%100;
    const similarity = shared / Math.sqrt(terms[a].tracks * terms[b].tracks);
    if (shared >= 2 && similarity >= .22) {
      links.set(id,similarity);
      order.push({a,b,similarity,shared});
    }
  }
  order.sort((a,b) => b.similarity-a.similarity || b.shared-a.shared || a.a-b.a || a.b-b.b);
  const groups = terms.map((_,index) => [index]);
  const owners = terms.map((_,index) => index);
  for (const {a,b} of order) {
    const left = owners[a], right = owners[b];
    if (left === right || groups[left].length+groups[right].length > 6) continue;
    const cross = groups[left].flatMap(x => groups[right].map(y => links.get(Math.min(x,y)*100+Math.max(x,y)) ?? 0));
    if (cross.reduce((sum,score) => sum+score,0)/cross.length < .22) continue;
    for (const member of groups[right]) owners[member] = left;
    groups[left].push(...groups[right]);
    groups[right] = [];
  }

  const clusters = groups.filter(group => group.length).map(group => {
    group.sort((a,b) => a-b);
    const members = group.map(index => terms[index]);
    const matches = new Map();
    for (const member of members) for (const id of member.trackIds) matches.set(id,(matches.get(id) ?? 0)+1);
    const matchingTracks = tracks.filter(track => matches.has(track.id))
      .sort((a,b) => matches.get(b.id)-matches.get(a.id) || b.plays-a.plays || b.ms-a.ms || a.id-b.id);
    const artistCount = new Set(matchingTracks.map(track => track.artistKey).filter(Boolean)).size;
    const plays = matchingTracks.reduce((sum,track) => sum+track.plays,0);
    const ms = matchingTracks.reduce((sum,track) => sum+track.ms,0);
    const sharedTracks = matchingTracks.filter(track => matches.get(track.id)>1).length;
    return {id:members.map(row => row.term).sort().join(' · '), words:members.map(row => {
      const {trackIds, ...summary} = row;
      return summary;
    }), tracks:matchingTracks.length, artists:artistCount, plays, ms, sharedTracks, trackIds:matchingTracks.map(track => track.id)};
  }).sort((a,b) => Number(b.words.length>1)-Number(a.words.length>1) ||
    (metric === 'tracks' ? b.tracks-a.tracks : b[metric]-a[metric]) || b.artists-a.artists || a.id.localeCompare(b.id));
  return {clusters, recurringTerms:ranked.length};
}

function safeCell(value) {
  const content = String(value ?? '');
  const neutral = /^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(content) ? "'" + content : content;
  return '"' + neutral.replaceAll('"','""') + '"';
}
export function candidateCsv(rows) {
  return ['Position,Track,Artist,Album,Spotify URI,Spotify URL,Plays in view',...rows.map((row,index) => [
    index+1,row.title,row.artist,row.album,row.uri,spotifyUrl(row.uri),row.plays
  ].map(safeCell).join(','))].join('\r\n');
}
export function spotifyUrl(uri) {
  return trackUri.test(uri) ? 'https://open.spotify.com/track/' + uri.slice(14) : '';
}
