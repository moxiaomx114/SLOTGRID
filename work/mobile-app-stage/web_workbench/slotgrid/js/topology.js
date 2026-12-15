'use strict';
((G) => {
  const campus = () => G.state.campus;
  const node = id => campus().nodes.find(n => n.id === id);
  const esc = G.esc;
  G.node = node;
  const graph = () => ['graph','2d'].includes(G.state.mapView);
  const BASE_WALK_SPEED = 4.8;
  function travelTime(edge, mode = G.activeMode()) {
    const speed = Number(mode.speedKmh);
    if (speed <= 0 || !Number.isFinite(speed)) return Infinity;
    const walkMin = Number(edge.walkMin) || 5;
    const bikeMin = Number(edge.bikeMin) || walkMin * 0.44;
    const weatherMul = G.state.rain && mode.id !== 'snow' ? 1.28 : 1;
    if (mode.id === 'bike') return bikeMin * (bikeSpeed() / speed) * weatherMul;
    if (mode.id === 'ebike') return bikeMin * .77 * 19 / speed * weatherMul;
    if (mode.id === 'snow') return walkMin * 1.28 * 3.6 / speed;
    const learned = campus().id === 'jlu_south' && edge.id === 'e1' && mode.id === 'walk' && G.state.proposals?.p1 === 'accepted';
    return walkMin * (BASE_WALK_SPEED / speed) * (learned ? .84 : 1) * weatherMul;
  }
  function minutes(edge, mode = G.activeMode()) {
    if (isEdgeClosed(edge) || (edge.attr === 'stairs' && mode.stairs === false)) return Infinity;
    return travelTime(edge, mode);
  }
  function shortest(from, to, mode = G.activeMode()) {
    const { nodes, edges } = campus();
    const dist = new Map([[from, 0]]), prev = new Map(), unseen = new Set(nodes.map(n => n.id));
    if (!unseen.has(from) || !unseen.has(to)) return { duration: Infinity, ids: [] };
    while (unseen.size) {
      let u, best = Infinity;
      for (const id of unseen) {
        if (dist.get(id) < best) { u = id; best = dist.get(id); }
      }
      if (!u || u === to) break;
      unseen.delete(u);
      for (const edge of edges) {
        const v = edge.from === u ? edge.to : edge.to === u ? edge.from : null;
        if (!unseen.has(v)) continue;
        const cost = best + minutes(edge, mode);
        if (cost < (dist.get(v) ?? Infinity)) { dist.set(v, cost); prev.set(v, [u, edge.id]); }
      }
    }
    const ids = [];
    for (let v = to; prev.has(v); v = prev.get(v)[0]) ids.unshift(prev.get(v)[1]);
    return { duration: dist.get(to) ?? Infinity, ids };
  }
  G.shortest = shortest;
  G.edgeEstimate = () => 5;
  G.legKey = (from, to) => from + '->' + to;
  function findDirectEdge(from, to) {
    const matches = e => (e.from === from && e.to === to) || (e.from === to && e.to === from);
    return campus().edges.find(e => e.manualWalk === true && matches(e)) || campus().edges.find(matches) || null;
  }
  function isEdgeClosed(edge) {
    return Boolean(edge && (edge.attr === 'blocked' || (G.state.closed || []).includes(edge.id)));
  }
  G.directLegEstimate = (from, to, mode = G.activeMode()) => {
    const a = node(from), b = node(to);
    if (!a || !b) return { duration: Infinity, walkMin: Infinity, source: 'missing', edgeId: null, blocked: true };
    if (from === to) return { duration: 0, walkMin: 0, source: 'same', edgeId: null, blocked: false };
    const walkMode = (G.state.modes || []).find(m => m.id === 'walk') || { id: 'walk', speedKmh: BASE_WALK_SPEED, overheadMin: 0, stairs: true };
    const directEdge = findDirectEdge(from, to);
    const directBlocked = Boolean(directEdge && (isEdgeClosed(directEdge) || (directEdge.attr === 'stairs' && mode.stairs === false)));
    if (directEdge?.manualWalk === true && !directBlocked && Number(directEdge.walkMin) > 0) {
      const duration = travelTime(directEdge, mode);
      if (Number.isFinite(duration)) {
        return {
          duration,
          walkMin: +(Number(directEdge.walkMin) || G.edgeEstimate(from, to)).toFixed(1),
          source: 'measured',
          edgeId: directEdge.id,
          blocked: false,
        };
      }
    }
    const path = G.shortest(from, to, mode);
    if (Number.isFinite(path.duration)) {
      const walkPath = G.shortest(from, to, walkMode);
      const walkMin = Number.isFinite(walkPath.duration) ? +walkPath.duration.toFixed(1) : G.edgeEstimate(from, to);
      return {
        duration: path.duration,
        walkMin,
        source: directBlocked ? 'detour' : 'graph',
        edgeId: path.ids.length === 1 && path.ids[0] === directEdge?.id ? directEdge.id : null,
        blocked: false,
      };
    }
    const baseWalk = G.edgeEstimate(from, to) * (directBlocked ? 1.35 : 1);
    const virtualEdge = { walkMin: baseWalk, bikeMin: +(baseWalk * BASE_WALK_SPEED / bikeSpeed()).toFixed(1), attr: 'normal' };
    const fallbackDuration = travelTime(virtualEdge, mode);
    return {
      duration: Number.isFinite(fallbackDuration) ? fallbackDuration : baseWalk,
      walkMin: +baseWalk.toFixed(1),
      source: directBlocked ? 'detour' : 'estimate',
      edgeId: directEdge?.id || null,
      blocked: false,
    };
  };
  G.buildRouteLeg = (from, to, index) => {
    const s = G.state, key = G.legKey(from, to);
    const mode = s.modes?.find(item => item.id === s.routeLegModes?.[key]) || G.activeMode();
    const est = G.directLegEstimate(from, to, mode);
    const steps = Number.isFinite(est.duration) && from && to && from !== to
      ? [{ edgeId: est.edgeId, from, to, direct: true, modeId: mode.id, legIndex: index, source: est.source, walkMin: est.walkMin }]
      : [];
    const duration = Number.isFinite(est.duration)
      ? est.duration + (est.duration > 0 ? Number(mode.overheadMin) || 0 : 0)
      : Infinity;
    return { index, key, from, to, modeId: mode.id, duration, walkMin: est.walkMin, source: est.source, edgeId: est.edgeId, steps };
  };
  G.route = (trip = G.trip()) => {
    const s = G.state, preview = trip.preview, omitted = new Set(s.omitIds || []);
    const executing = !preview && ['travel','handle'].includes(s.phase);
    const isFreeErrand = !trip.isReturnHome && (trip.targetKind === 'block' || trip.noClassToday || !trip.destination);
    const hasEta = trip.isReturnHome || isFreeErrand;
    const current = G.currentTripStop(trip);
    let stops;
    if(preview) {
      stops = trip.stops;
    } else if(trip.isReturnHome) {
      stops = current ? [current, ...trip.stops.filter(stop => stop !== current)] : trip.stops;
    } else if(executing && Array.isArray(s.activeStopIds)) {
      const cursor = s.currentStopId ? s.activeStopIds.indexOf(s.currentStopId) : -1;
      const byId = new Map(trip.stops.map(stop => [G.tripStopId(stop), stop]));
      stops = cursor < 0 ? [] : s.activeStopIds.slice(cursor).map(id => byId.get(id))
        .filter(stop => stop && !omitted.has(G.tripStopId(stop)) && !s.routeSkippedEventIds?.includes(stop.eventId));
    } else {
      const cursor = s.currentStopId ? trip.stops.indexOf(current) : s.stop || 0;
      stops = trip.stops.filter((stop, index) => (!executing || (cursor >= 0 && index >= cursor))
        && !omitted.has(G.tripStopId(stop)) && !(!s.omitIds && s.omit?.includes(index))
        && !s.routeSkippedEventIds?.includes(stop.eventId));
    }
    const links = [], steps = [], legs = [];
    let routeFrom = trip.departFrom, travelDuration = 0, handling = 0, queueMinutes = 0, blockedAt = null;
    const departure = trip.isFutureDay ? preview.start : Math.max(G.nowMinutes(), preview?.start ?? 0);
    const elapsed = hasEta && executing && Number.isFinite(s.legAt)
      ? Math.max(0, Math.floor(Date.now() / 60000) - Math.floor(s.legAt / 60000)) : 0;
    const delay = preview ? 0 : (Number(s.queue) || 0) + (Number(s.delay) || 0);
    const handlingNow = executing && s.phase === 'handle';
    const stationTimes = Object.create(null);
    const routePoints = [...stops.map(v => v.nodeId), ...(trip.destination && !trip.destinationUnmapped ? [trip.destination] : [])];
    for (let index = 0; index < routePoints.length; index += 1) {
      const to = routePoints[index], leg = G.buildRouteLeg(routeFrom, to, index);
      if (!Number.isFinite(leg.duration)) { blockedAt = to; travelDuration = Infinity; break; }
      legs.push(leg);
      travelDuration += leg.duration;
      const stop = stops[index];
      if (stop) {
        const station = node(stop.nodeId);
        const fallback = !window.ReactNativeWebView && stop.nodeId === 'cainiao' && s.proposals?.p2 === 'accepted' ? 2 : 0;
        const stationArrival = hasEta
          ? handlingNow && index === 0 ? departure - elapsed
            : Math.max(departure, departure - elapsed + travelDuration + handling + delay)
          : departure + travelDuration + handling;
        const estQueueMin = trip.isReturnHome && !stop.eventId ? 0
          : G.resolveNodeQueueMinutes(station, Math.floor(stationArrival), fallback);
        const estHandleMin = Number(stop.estHandleMin) || 0;
        stationTimes[G.tripStopId(stop)] = { estQueueMin, estHandleMin };
        queueMinutes += estQueueMin;
        handling += estHandleMin + estQueueMin;
      }
      for (const step of leg.steps) {
        steps.push(step);
        if (step.edgeId) links.push(step.edgeId);
      }
      routeFrom = to;
    }
    const duration = !trip.destinationUnmapped && Number.isFinite(travelDuration) ? Math.ceil(travelDuration) : Infinity;
    const result = { links, steps, legs, stops, handling, queueMinutes, stationTimes, duration, blockedAt, isFreeErrand,
      destinationUnmapped: Boolean(trip.destinationUnmapped) };
    if(hasEta) {
      const stationTime = stationTimes[G.tripStopId(stops[0])];
      const travelElapsed = handlingNow ? 0 : Math.min(elapsed, legs[0]?.duration || 0);
      const serviceElapsed = handlingNow
        ? Math.min(elapsed, (stationTime?.estHandleMin || 0) + (stationTime?.estQueueMin || 0) + delay)
        : Math.min(delay, elapsed - travelElapsed);
      const remainingTravel = travelDuration - travelElapsed;
      const remainingHandling = handling + delay - serviceElapsed;
      const remainingMin = Math.ceil(remainingTravel + remainingHandling);
      return { ...result, isReturnHome: Boolean(trip.isReturnHome), margin: null, critical: false, remainingMin,
        remainingTravelMin: Math.ceil(remainingTravel), remainingHandleMin: Math.ceil(remainingHandling), etaMin: departure + remainingMin };
    }
    const context=executing?null:G.standbyContext?.();
    const budget=preview?preview.end-departure:executing?s.budget:context?.kind==='before_class'?context.remainMin:NaN;
    const margin = budget - Math.ceil(duration + handling) - delay - (preview?0:Number(s.drift)||0);
    return { ...result, margin };
  };
  G.critical = (route = G.route()) => {
    const trip=G.trip(),executing=['travel','handle'].includes(G.state.phase);
    if(route?.isFreeErrand||route?.isReturnHome||trip.isReturnHome||trip.destinationUnmapped)return false;
    if(!executing&&(G.standbyContext().kind!=='before_class'||trip.isFutureDay
      ||trip.nextClassTime!==G.standbyContext().nextClass?.start||(route.duration===0&&route.handling===0)))return false;
    if(G.state.simRisk||G.state.hardLocked)return true;
    return !Number.isFinite(route.duration)||route.margin<=5;
  };

  const CAMPUS_PLATE = [[8,120],[168,14],[378,83],[378,139],[175,228],[8,176]];
  function baseDimensions(node) {
    return { w: (Number(node.w) || 20) + 2, d: (Number(node.d) || 14) + 2 };
  }
  function baseCorners(node) {
    const { x, y } = node, { w, d } = baseDimensions(node);
    return [[x-w+d,y-(w+d)/2],[x+w+d,y+(w-d)/2],[x+w-d,y+(w+d)/2],[x-w-d,y+(d-w)/2]];
  }
  function fitsCampusPlate(node) {
    const corners = baseCorners(node);
    return CAMPUS_PLATE.every(([ax,ay], index) => {
      const [bx,by] = CAMPUS_PLATE[(index+1)%CAMPUS_PLATE.length];
      const dx = bx-ax, dy = by-ay, inset = 4*Math.hypot(dx,dy);
      return corners.every(([x,y]) => dx*(y-ay)-dy*(x-ax) >= inset
        && dx*(y-2.5-ay)-dy*(x-ax) >= inset);
    });
  }
  function campusBasesOverlap(a,b) {
    const dx = a.x-b.x, dy = a.y-b.y;
    const aa = baseDimensions(a), bb = baseDimensions(b);
    // Invert the isometric projection and apply the separating axes of the two bases.
    const isoOverlap = Math.abs(dy+dx/2) < aa.w+bb.w+2 && Math.abs(dy-dx/2) < aa.d+bb.d+2;
    return isoOverlap || (Math.abs(dx)<40 && Math.abs(dy)<30);
  }
  function findCampusPosition(building, occupied, preferred) {
    let best = null, bestScore = Infinity;
    const tryPosition = (point) => {
      const candidate = { ...building, ...point };
      if (!fitsCampusPlate(candidate) || occupied.some(other => campusBasesOverlap(candidate,other))) return;
      const dx = point.x-preferred.x, dy = point.y-preferred.y;
      let score = dx*dx+2*dy*dy;
      for (const other of occupied) {
        const base = baseDimensions(other), own = baseDimensions(candidate);
        const sum = base.w+base.d+own.w+own.d;
        const distance = Math.hypot((point.x-other.x)/(sum*.85),(point.y-other.y)/(sum*.55));
        score += 2400*Math.max(0,1-distance)**2;
      }
      if (score < bestScore) { bestScore = score; best = point; }
    };
    tryPosition({ x: preferred.x, y: preferred.y });
    for (let y=24; y<=216; y+=4) {
      for (let x=20; x<=368; x+=4) tryPosition({ x,y });
    }
    return best;
  }

  G.campusBasesOverlap = campusBasesOverlap;
  G.fitsCampusPlate = fitsCampusPlate;
  G.findCampusPosition = findCampusPosition;
  G.organizeCampusNodes = nodes => {
    const bySize = [...nodes].sort((a,b) => {
      const aa = baseDimensions(a), bb = baseDimensions(b);
      return bb.w*bb.d-aa.w*aa.d || String(a.id).localeCompare(String(b.id),'en');
    });
    const orderings = [bySize,[...bySize].sort((a,b)=>a.y-b.y||a.x-b.x),[...bySize].reverse()];
    const preferences = [
      n=>n,
      n=>({x:n.x<192?75:316,y:n.y<120?65:177}),
      n=>({x:192+(n.x-192)*1.25,y:120+(n.y-120)*1.25}),
    ];
    for (const order of orderings) for (const preferred of preferences) {
      const placed = [], byId = new Map();
      for (const building of order) {
        const position = findCampusPosition(building, placed, preferred(building));
        if (!position) break;
        const result = {...building,...position};
        placed.push(result);
        byId.set(result.id,result);
      }
      if (placed.length===nodes.length) return nodes.map(n=>byId.get(n.id));
    }
    return null;
  };
  const project = (x, y, z) => [x - y, (x + y) / 2 - z];
  const polygon = (points, cls) => '<polygon class="' + cls + '" points="' + points.map(p => p.join(',')).join(' ') + '"/>';
  // Boxes share one isometric projection, so rooftop additions and annexes track W/D/H.
  function drawBoxModel(w, d, h, z = 0, x = 0, y = 0, roof = 'roof', windows = false, windowStep = 7) {
    const p = (i, j, k) => project(x + i, y + j, z + k);
    let faces = polygon([p(-w,d,h),p(w,d,h),p(w,d,0),p(-w,d,0)], 'facade') +
      polygon([p(w,d,h),p(w,-d,h),p(w,-d,0),p(w,d,0)], 'shade') +
      polygon([p(-w,-d,h),p(w,-d,h),p(w,d,h),p(-w,d,h)], roof);
    if (windows) {
      for (let f = 3; f < h - 2; f += 6) {
        for (let i = -w + 2; i < w - 3; i += windowStep) faces += polygon([p(i,d,f),p(i+3.5,d,f),p(i+3.5,d,f+2),p(i,d,f+2)], 'window');
        for (let j = -d + 2; j < d - 3; j += windowStep) faces += polygon([p(w,j,f),p(w,j+3.5,f),p(w,j+3.5,f+2),p(w,j,f+2)], 'side-window');
      }
    }
    return faces;
  }
  const bounded = (value, min, max, fallback) => Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
  const safeColor = value => typeof value === 'string' && /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(value) ? value : '';
  function customBuilding(n, appearance) {
    const spec = n.modelSpec;
    if (!Array.isArray(spec?.parts)) return '';
    const density = bounded(appearance.windowDensity, 0, 2, 1);
    const inherited = { roof: safeColor(spec.palette?.roof || appearance.tint),
      facade: safeColor(spec.palette?.facade), shade: safeColor(spec.palette?.shade) };
    const custom = spec.parts.slice(0, 20).map(part => {
      if (!part || !['box','gable','roof','dome','wing','plaza','bridge'].includes(part.type)) return '';
      const w = bounded(part.w, 1, 25, 10), d = bounded(part.d, 1, 20, 7);
      const h = bounded(part.h, 1, 48, part.type === 'plaza' ? 1 : 12);
      const x = bounded(part.x, -22, 22, 0), y = bounded(part.y, -22, 22, 0);
      const z = bounded(part.z, 0, 52 - h, part.type === 'bridge' ? Math.min(7, 52 - h) : 0);
      const p = (i,j,k) => project(x+i,y+j,z+k);
      let body;
      if (part.type === 'dome') {
        const [cx,cy] = p(0,0,0), radius = Math.max(w,d);
        body = '<path class="roof" d="M'+(cx-radius)+' '+cy+'a'+radius+' '+h+' 0 0 1 '+(2*radius)+' 0a'+radius+' '+(radius/3)+' 0 0 1 '+(-2*radius)+' 0Z"/>';
      } else if (part.type === 'gable' || part.type === 'roof') {
        body = polygon([p(-w,d,0),p(w,d,0),p(0,d,h)],'facade')
          + polygon([p(0,d,h),p(w,d,0),p(w,-d,0),p(0,-d,h)],'roof');
      } else {
        const windows = part.type !== 'plaza' && part.windows !== false && density > 0;
        body = drawBoxModel(w,d,h,z,x,y,'roof',windows,Math.max(4,Math.round(7/density)));
      }
      const colors = Object.entries(inherited).map(([name,value]) => {
        const color = safeColor(part.palette?.[name]) || value;
        return color ? '--sg-model-'+name+':'+color : '';
      }).filter(Boolean).join(';');
      return '<g style="'+colors+'">'+body+'</g>';
    }).join('');
    return custom;
  }
  G.buildingModel = n => {
    const appearance = campus()?.visualStyle || {};
    const custom = customBuilding(n, appearance);
    const stroke = bounded(appearance.strokeWidth, .2, 3, .65);
    const shadow = bounded(appearance.shadowDepth, 0, 12, 0);
    const tint = safeColor(appearance.tint);
    const style = '--sg-model-stroke:'+stroke+(tint?';--sg-model-roof:'+tint:'');
    const shadowMarkup = shadow ? '<g transform="translate('+shadow+' '+(shadow/2)+')" opacity=".24">'
      +polygon([project(-22,-16,0),project(22,-16,0),project(22,16,0),project(-22,16,0)],'model-ground-shadow')+'</g>' : '';
    if (custom || Object.keys(appearance).length) return shadowMarkup+'<g class="custom-building" style="'+style+'">'
      +(custom||legacyBuildingModel(n,bounded(appearance.windowDensity,0,2,1)))+'</g>';
    return legacyBuildingModel(n);
  };
  function legacyBuildingModel(n,density=1) {
    const drawBox = (w,d,h,z,x,y,roof,windows) => drawBoxModel(w,d,h,z,x,y,roof,windows&&density>0,Math.max(4,Math.round(7/density)));
    const w = Number(n.w) || 20, d = Number(n.d) || 14, h = Number(n.h) || 22;
    const box = drawBox;
    const base = box(w + 2, d + 2, 2.5);
    switch (n.kind) {
      case 'dorm': // Stepped twin residence wings surrounding a lower stairwell.
        return base + box(w*.44,d,h,2,-w*.53,0,'roof',true) + box(w*.17,d*.72,h*.63,2,0,0,'roof-cap',true) + box(w*.42,d,h*.83,2,w*.55,0,'roof',true);
      case 'library': { // Raised reading hall with a triangular pediment and entrance colonnade.
        const hall = box(w*.94,d*.83,h*.7,2,0,-d*.13,'roof',true);
        const p = (x,y,z) => project(x,y,z+2);
        let columns = '';
        for (const x of [-.78,-.26,.26,.78]) columns += box(1.3,1.3,h*.61,2,x*w,d*.88,'roof-cap');
        return base + hall + columns + box(w,d*.19,2,h*.60+2,0,d*.84,'roof-cap') +
          polygon([p(-w,d,h*.68),p(w,d,h*.68),p(0,d,h)],'gable-front') +
          polygon([p(0,d,h),p(w,d,h*.68),p(w,-d,h*.68),p(0,-d,h)],'roof');
      }
      case 'canteen': { // Low dining hall with a sawtooth kitchen roof.
        const hall = box(w,d,h*.63,2,0,0,'roof',true);
        let ridges = '';
        for (let i = 0; i < 3; i++) {
          const a = -w+2*w*i/3, b = a+2*w/3, low = h*.63+2, high = h+2;
          ridges += polygon([project(a,d,low),project(b,d,low),project(b,d,high)],'gable-front') +
            polygon([project(a,-d,low),project(b,-d,high),project(b,d,high),project(a,d,low)],'roof-cap');
        }
        return base + hall + ridges;
      }
      case 'depot': { // Warehouse, loading dock and roll-up doors.
        const hall = box(w,d*.83,h,2,0,-d*.17);
        let doors = '';
        for (const f of [-.5,.4]) {
          const a = w*f-w*.18, b = w*f+w*.18, y = d*.66;
          doors += polygon([project(a,y,3),project(b,y,3),project(b,y,h*.65+2),project(a,y,h*.65+2)],'loading-door');
        }
        return base + hall + doors + box(w*.94,d*.19,2,2,0,d*.82,'roof-cap');
      }
      default: // Teaching block with a raised service core and ribbon windows.
        return base + box(w,d,h,2,0,0,'roof',true) + box(w*.36,d*.49,4,h+2,-w*.18,0,'roof-cap');
    }
  }
  function road(e, flat) {
    const a = node(e.from), b = node(e.to);
    if (flat) {
      if (e.id === 'e8') return [[a.x,a.y],[a.x+12,a.y+22],[b.x-15,b.y+38],[b.x,b.y]];
      const dx = b.x-a.x, dy = b.y-a.y, k = Math.min(Math.abs(dx),Math.abs(dy))*.55;
      const bend = Math.abs(dx)>Math.abs(dy) ? [a.x+Math.sign(dx)*k,b.y] : [b.x,a.y+Math.sign(dy)*k];
      return [[a.x,a.y],bend,[b.x,b.y]];
    }
    return isoRoad(a,b);
  }
  function isoRoad(a,b) {
    const dx = b.x-a.x, dy = b.y-a.y;
    const positive = (dx+2*dy)/2, negative = (dx-2*dy)/2;
    const first = [a.x+positive,a.y+positive/2];
    const second = [a.x+negative,a.y-negative/2];
    const clearance = ([x,y]) => Math.min(x-8,378-x,y-14,228-y);
    const elbow = clearance(first)>=clearance(second)?first:second;
    return [[a.x,a.y],elbow,[b.x,b.y]].filter(([x,y],index,all) => !index || x!==all[index-1][0] || y!==all[index-1][1]);
  }
  G.isoRoad = isoRoad;
  const routePath = pts => 'M' + pts.map(p => p.join(' ')).join(' L');
  function midpoint(points) {
    const lengths = points.slice(1).map((b,i) => Math.hypot(b[0]-points[i][0],b[1]-points[i][1]));
    let remain = lengths.reduce((a,b) => a+b, 0) / 2;
    for (let i=0; i<lengths.length; i++) {
      if (remain <= lengths[i]) {
        const t = remain/(lengths[i] || 1), a = points[i], b = points[i+1];
        return [a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];
      }
      remain -= lengths[i];
    }
    return points[0];
  }
  const sight = '<g class="target-sight"><circle class="target-outer" r="13" stroke-dasharray="14 6"/><path class="target-inner" d="M-8-3v-5h5m6 0h5v5m0 6v5H3m-6 0h-5V3"/></g>';
  const displayMin = n => Number.isFinite(n) ? String(+n.toFixed(1)) : '×';
  const modeClass = id => id === 'ebike' ? 'bike' : ['bike','snow'].includes(id) ? id : 'walk';
  const attr = (action, id, label) => ' role="button" tabindex="0" data-action="'+action+'" data-value="'+esc(id)+'" aria-label="'+esc(label)+'"';
  function computeVisibleNodeIds(c, trip, route, edit, decorative, itinerary) {
    if (!edit && G.state.wireMode) return null;
    const ed = edit ? G.editorState?.() : null;
    if (edit && (graph() || ed?.tool === 'place' || ed?.tool === 'link')) return null;
    const scope = G.state.mapScope || 'all';
    if (decorative || (scope !== 'today' && scope !== 'week')) return null;
    const activeOnly = !edit && !itinerary;
    const focus = itinerary && scope === 'today' ? new Set()
      : G.scheduleFocusNodeIds?.(scope, { activeOnly }) || new Set();
    if (edit) {
      if (!focus.size) return new Set(c.origin ? [c.origin] : []);
      const keep = new Set(focus);
      if (c.origin) keep.add(c.origin);
      return keep;
    }
    const keep = new Set(focus);
    if (itinerary) {
      if (itinerary.origin) keep.add(itinerary.origin);
      for (const item of itinerary.items) if (item.nodeId) keep.add(item.nodeId);
    } else {
      if (G.state.position) keep.add(G.state.position);
      if (trip?.departFrom) keep.add(trip.departFrom);
      if (trip?.destination) keep.add(trip.destination);
      for (const st of (route?.stops || [])) if (st.nodeId) keep.add(st.nodeId);
      const beat = computeMapBeat(trip, route, null);
      if (beat.nodeId) keep.add(beat.nodeId);
    }
    if (!keep.size) {
      if (c.origin) keep.add(c.origin);
      else return null;
    }
    return keep;
  }
  G.computeVisibleNodeIds = computeVisibleNodeIds;
  function computeMapBeat(trip, route, itinerary) {
    const s = G.state, c = campus();
    if (itinerary) {
      const activeItem = itinerary.items.find(item => item.state === 'active') || null;
      const isToday = itinerary.isoDate === itinerary.todayIso;
      if (isToday && activeItem && activeItem.startMin <= itinerary.nowMin && itinerary.nowMin < activeItem.endMin) {
        return {
          beat: 'resident',
          nodeId: activeItem.nodeId,
          label: activeItem.kind === 'course' ? '上课中' : '进行中',
          activeItem,
        };
      }
      if (isToday && !activeItem && itinerary.items.length > 0) {
        const origin = G.homeOrigin();
        if (origin?.id === s.position && G.manualPositionToday()) {
          return { beat: 'resident', nodeId: origin.id, label: G.homeIsDorm(origin) ? '已归寝' : '当前驻留' };
        }
        return { beat: 'resident', nodeId: itinerary.items.at(-1).nodeId || itinerary.origin, label: '已收工' };
      }
      if (isToday && activeItem) {
        const leg = itinerary.legs.find(leg => leg.toItem === activeItem);
        if (leg?.steps.length) return { beat: 'transit', nodeId: leg.from, targetId: leg.to, activeItem };
        return { beat: 'resident', nodeId: activeItem.nodeId, label: '等候开始', activeItem };
      }
      return { beat: 'preview', nodeId: itinerary.origin || c.origin, targetId: '' };
    }
    if(trip?.preview){
      const leg=route?.legs?.find(item=>item.steps.length);
      return leg?{beat:'preview',nodeId:leg.from,targetId:leg.to}
        :{beat:'resident',nodeId:trip.departFrom,label:'预览 · 同楼或原地驻留'};
    }
    const activeCourse = G.activeCourse?.();
    if (s.phase === 'handle') {
      return { beat: 'resident', nodeId: (trip && G.currentTripStop(trip)?.nodeId) || s.position || c.origin, label: '办理中' };
    }
    if (s.phase === 'class') {
      return { beat: 'resident', nodeId: (!G.isOnlineCourse?.(activeCourse) && node(activeCourse?.nodeId)?.id) || s.position || c.origin, label: '上课中' };
    }
    if (s.phase === 'focus' && !s.focus?.routePlanned) {
      return { beat: 'resident', nodeId: s.position || c.origin, label: s.focus?.status === 'paused' ? '专注暂停' : '专注中' };
    }
    if (s.phase === 'finish') {
      return { beat: 'resident', nodeId: s.position || trip?.destination || c.origin, label: '已到达' };
    }
    if (s.phase === 'idle' && activeCourse) {
      return { beat: 'resident', nodeId: (!G.isOnlineCourse?.(activeCourse) && node(activeCourse?.nodeId)?.id) || s.position || c.origin, label: '上课中' };
    }
    const nextLeg = s.phase === 'travel' ? route?.legs?.[0] : route?.legs?.find(leg => leg.steps?.length);
    if (s.phase === 'idle') {
      const origin = G.homeOrigin();
      const atOrigin = origin?.id === s.position;
      if (!trip?.explicitStops?.length && (!nextLeg || !trip?.destination || trip.destination === s.position)) {
        const label = trip?.targetKind === 'block' && trip.destination === s.position
          ? trip.targetStartMin > G.nowMinutes() ? '等候开始' : '进行中'
          : atOrigin && G.homeIsDorm(origin) ? '已归寝' : '当前驻留';
        return { beat: 'resident', nodeId: s.position || c.origin, label };
      }
    }
    if (!nextLeg?.steps?.length) {
      return { beat: 'resident', nodeId: s.position || trip?.departFrom || c.origin, label: '当前驻留' };
    }
    return {
      beat: 'transit',
      nodeId: nextLeg.from,
      targetId: nextLeg.to,
    };
  }
  G.computeMapBeat = computeMapBeat;
  function visibleRouteWires(route, itinerary, beat) {
    if (!itinerary && G.state.wireMode) return route.legs;
    if (beat.beat === 'resident') return [];
    if (!itinerary) return G.state.phase === 'travel' && beat.beat!=='preview' ? route.legs.slice(0, 1) : route.legs;
    return itinerary.isoDate === itinerary.todayIso ? itinerary.legs.filter(leg => leg.state === 'active') : itinerary.legs;
  }
  const editorShowsEdge = (edge, flat, tool) => flat || tool === 'link' || edge.manualWalk === true || isEdgeClosed(edge);
  const legSourceLabel = source => ({ measured: '实测锁定', edge: '直连路网', graph: '路网推算', detour: '绕行推算', estimate: '待校准基线', same: '同楼直转' }[source] || '待校准基线');

  function mapScene(prefix, edit, decorative, flat, itinerary, context) {
    const s = G.state, c = campus(), trip = edit || decorative || itinerary ? null : (context?.trip || G.trip());
    const route = edit || decorative ? null : itinerary || context?.route || G.route();
    const beat = !edit && !decorative ? computeMapBeat(trip, route, itinerary) : { beat: 'edit', nodeId: '', targetId: '' };
    const hot = !edit && !itinerary && beat.beat === 'transit' && G.critical(route);
    const state = edit ? G.editorState() : {};
    const target = beat.beat === 'resident' ? beat.nodeId : beat.targetId;
    const actions = (action,id,label) => decorative ? '' : attr(edit ? 'editor-'+action : action,id,label);
    const visibleIds = computeVisibleNodeIds(c, trip, route, edit, decorative, itinerary);
    const showNode = id => !visibleIds || visibleIds.has(id);
    let roads = '', power = '', labels = '', routeHits = '', badges = '', wirePills = '';
    let beaconBounds;
    const extent = [];
    const showRoadEdges = edit || decorative;
    for (const e of showRoadEdges ? c.edges : []) {
      if (!node(e.from) || !node(e.to)) continue;
      if (!showNode(e.from) || !showNode(e.to)) continue;
      if (edit && !editorShowsEdge(e, flat, state.tool)) continue;
      const pts = road(e,flat), path = routePath(pts), blocked = isEdgeClosed(e);
      const [x,y] = midpoint(pts), label = e.label || '校园道路';
      extent.push(...pts);
      roads += '<g class="map-edge'+(blocked?' closed':'')+(e.manualWalk===true?' measured':'')+(edit&&!flat&&state.tool!=='link'?' subtle-calibrated':'')+'"'+actions('edge',e.id,label)+'><title>'+esc((node(e.from)?.name||'')+' ↔ '+(node(e.to)?.name||'')+' · '+(e.manualWalk===true?'实测锁定':'待校准基线'))+'</title><path class="road-bed" d="'+path+'"/><path class="road-line" d="'+path+'"/><path class="hit" d="'+path+'"/></g>';
      if (flat) {
        const line = displayMin(e.walkMin)+'′ '+(e.manualWalk===true?'实测':'基线'), width = Math.max(25, line.length*4);
        extent.push([x-width/2,y-5],[x+width/2,y+5]);
        labels += '<g class="edge-legend" transform="translate('+x+' '+y+')"'+actions('edge',e.id,label+' 步行 / 当前 '+line)+'><rect x="'+(-width/2)+'" y="-5" width="'+width+'" height="10"/><text text-anchor="middle" y="2.6">'+line+'</text></g>';
      } else if (blocked) {
        labels += '<g transform="translate('+x+' '+y+')" class="barrier-hit"'+actions('edge',e.id,label)+'><path d="M-10 3V-4l19-7v7z" fill="url(#'+prefix+'-stripe)"/><path d="M-10-4l-3-2 19-7 3 2z" fill="#ff9975"/></g>';
      }
    }
    const drawnLegs = edit || decorative ? [] : visibleRouteWires(route, itinerary, beat);
    const wireOrder = new Map(drawnLegs.map((leg, index) => [leg, index]));
    const legDuration = 'calc(var(--ef-dur-wire, 680ms) / '+Math.max(1, drawnLegs.length)+')';
    const badge = (id, label, cls, offset=0) => {
      const n = node(id);
      const wide = /[一-龥]/.test(label), half = wide ? 15 : 8;
      if (n && showNode(id)) extent.push([n.x+offset-half,n.y-8],[n.x+offset+half,n.y+(itinerary?17:8)]);
      return n && showNode(id) ? '<g class="route-badge '+cls+'" transform="translate('+(Number(n.x)+offset)+' '+(Number(n.y)+(itinerary?9:0))+')">'+(wide?'<rect x="-15" y="-7" width="30" height="14" fill="var(--sg-recess)" stroke="var(--sg-line-required, #d6d7bf)"/>':'<circle r="8"/>')+'<text text-anchor="middle" y="2.6">'+label+'</text></g>' : '';
    };
    const dayLayers = {done:'',upcoming:'',active:''};
    const pairUses = new Map(), lastPairUse = new Map();
    const badgeTotals = new Map(), badgeUses = new Map();
    const increment = (map,key) => {
      const count = (map.get(key)||0)+1;
      map.set(key,count);
      return count;
    };
    const pairId = (a,b) => a < b ? a+'|'+b : b+'|'+a;
    for (const leg of drawnLegs) {
      if (leg.from && leg.to && leg.from !== leg.to) increment(pairUses, pairId(leg.from, leg.to));
    }
    if (itinerary) {
      for (const item of itinerary.items) increment(badgeTotals,item.nodeId);
    }
    let dayBadges = '';
    for (const leg of itinerary?.legs || drawnLegs) {
      const mode = modeClass(leg.modeId);
      const timing = 'calc('+legDuration+' * '+(wireOrder.get(leg) ?? 0)+')';
      const legAction = decorative ? '' : attr('leg-mode', leg.key, (node(leg.from)?.name||'')+' 到 '+(node(leg.to)?.name||'')+' 路段设置');
      const isResidentIncoming = Boolean(itinerary && beat.beat === 'resident' && leg.state === 'active');
      const visualState = isResidentIncoming ? 'done' : leg.state;
      const routeState = itinerary ? ' day-leg is-'+visualState : '';
      const animated = !itinerary || (leg.state === 'active' && !isResidentIncoming);
      const currentLeg=(!itinerary&&leg.index===0)||leg.state==='active';
      let cable = '<g class="power-leg mode-'+mode+routeState+'"'+(currentLeg?' data-current-leg="true"':'')+' style="--at:'+timing+';--leg:'+legDuration+'">';
      let hits = '';
      const a = node(leg.from), b = node(leg.to);
      if (wireOrder.has(leg) && a && b && leg.from !== leg.to && showNode(leg.from) && showNode(leg.to)) {
        let points = flat ? road({ from: leg.from, to: leg.to }, true) : isoRoad(a, b);
        if (points.length >= 2 && !points.every(([x,y]) => x===points[0][0] && y===points[0][1])) {
          const pKey = pairId(leg.from, leg.to);
          const count = pairUses.get(pKey) || 1;
          const laneWidth = count > 1 ? Math.min(5, 24 / (count - 1)) : 12;
          const hitWidth = Math.max(18, laneWidth + 10);
          if (count > 1) {
            const lane = increment(lastPairUse, pKey) - (count + 1) / 2;
            const dx = b.x - a.x, dy = b.y - a.y;
            const direction = leg.from < leg.to ? 1 : -1;
            const offset = direction * lane * laneWidth / (Math.hypot(dx, dy) || 1);
            points = points.map(([x,y]) => [x - dy * offset, y + dx * offset]);
          }
          extent.push(...points);
          const p = routePath(points), marker = 'url(#'+prefix+'-arrow-'+mode+')';
          if (!decorative) hits += '<path class="wire-hit" d="'+p+'" style="--route-hit-width:'+hitWidth+'"/>';
          const arrows = animated ? ' marker-end="'+marker+'"' : '';
          cable += '<path class="wire" pathLength="1" d="'+p+'"'+arrows+'/>';
          if (animated) {
            if (mode==='bike') cable += '<path class="wire bike-rail" pathLength="1" d="'+p+'" transform="translate(0 1.5)"/>';
            cable += '<path class="current-head" pathLength="1" d="'+p+'"/>';
            const [mx, my] = midpoint(points);
            const durText = displayMin(Math.ceil(leg.duration))+'分';
            const pw = Math.max(20, durText.length * 5 + 8);
            extent.push([mx - pw / 2, my - 6], [mx + pw / 2, my + 6]);
            wirePills += '<g class="wire-pill mode-'+mode+'" transform="translate('+mx+' '+my+')"'+legAction+'><rect x="'+(-pw/2)+'" y="-6" width="'+pw+'" height="12"/><text text-anchor="middle" y="3">'+durText+'</text></g>';
          }
        }
      }
      cable += '</g>';
      if (hits) routeHits += '<g class="route-leg-hit"'+legAction+'>'+hits+'</g>';
      if (itinerary) {
        if (hits) dayLayers[visualState] += cable;
        if (leg.index===0) dayBadges += badge(leg.from,'起点','day-badge is-upcoming',-17);
        const ordinal = String(leg.index+1).padStart(2,'0');
        const total = badgeTotals.get(leg.to), order = increment(badgeUses,leg.to);
        const offset = (order-(total+1)/2)*(total>4?52/(total-1):17);
        const label = isResidentIncoming ? '◉' : (leg.state==='done'?'✓':ordinal);
        dayBadges += badge(leg.to, label, 'day-badge is-'+(isResidentIncoming?'resident':leg.state), offset);
      } else {
        if (hits) power += cable;
        badges += (leg.index===0?badge(leg.from,beat.beat==='transit'?'当前':'起点','route-origin',leg.from===leg.to?-11:0):'')+
          badge(leg.to,leg.index===drawnLegs.length-1&&leg.to===trip.destination?'目标':String(leg.index+1).padStart(2,'0'),'route-destination',leg.from===leg.to?10:0);
      }
    }
    if (itinerary) power = dayLayers.done+dayLayers.upcoming+dayLayers.active;
    if (!edit && !decorative && beat.beat === 'resident' && beat.nodeId && node(beat.nodeId) && showNode(beat.nodeId)) {
      const rn = node(beat.nodeId);
      const text = '◉ ' + (beat.label || '当前驻留');
      const bw = Array.from(text).reduce((sum, ch) => sum + (/[^\x00-\xff]/.test(ch) ? 9.5 : 5.5), 12);
      const { w, d } = baseDimensions(rn);
      const by = rn.y - (w + d) / 2 - (Number(rn.h) || 22) - 27;
      beaconBounds = [rn.x - bw / 2, by - 2, rn.x + bw / 2, by + 15];
      extent.push([beaconBounds[0], beaconBounds[1]], [beaconBounds[2], beaconBounds[3]]);
      badges += '<g class="resident-beacon" transform="translate('+rn.x+' '+by+')"><line x1="0" y1="14" x2="0" y2="24"/><rect x="'+(-bw/2)+'" y="0" width="'+bw+'" height="14"/><text text-anchor="middle" y="10">'+esc(text)+'</text></g>';
    } else if (!edit && !decorative && !drawnLegs.length) {
      badges += badge(itinerary?.origin || trip?.departFrom,'当前','route-origin');
    }
    const poweredNodes = new Set(edit || decorative ? [] : beat.beat === 'resident'
      ? [beat.nodeId].filter(Boolean)
      : itinerary
      ? [itinerary.origin,...itinerary.items.map(item=>item.nodeId)]
      : [trip.departFrom,...drawnLegs.map(leg=>leg.to)]);
    const shown = c.nodes.filter(n=>showNode(n.id));
    const callouts = flat ? '' : buildingCallouts(shown,extent,beaconBounds);
    const buildings = shown.sort((a,b) => a.y-b.y).map(n => {
      const risky = hot && n.id===target;
      const top = -(Number(n.h)||22)-5;
      if (flat) extent.push([n.x-24,n.y-13],[n.x+24,n.y+23]);
      const drag = edit && state.tool==='drag' ? ' data-drag-node="'+esc(n.id)+'"' : '';
      const live = poweredNodes.has(n.id), selected = edit && state.start === n.id, landing = edit && state.landed === n.id;
      const isResident = beat.beat === 'resident' && n.id === beat.nodeId;
      const cls = [live?'powered':'',isResident?'resident':'',risky?'hot':'',selected?'link-source':'',landing?'landing':''].filter(Boolean).join(' ');
      const name = esc(n.name), code = esc(n.code);
      const shortName = esc(Array.from(n.name).length>7 ? Array.from(n.name).slice(0,6).join('')+'…' : n.name);
      const ap = actions('node',n.id,n.name+' '+n.code);
      const lock = '<path class="landing-lock" d="M-29-24v-7h9m39 0h10v7m0 35v7h-10m-39 0h-9v-7"/>';
      const content = flat ? '<path class="graph-chip" d="M-19-9h32l6 6V9h-32l-6-6z"/><text class="graph-code" text-anchor="middle" y="2.8">'+code+'</text><text class="graph-name" text-anchor="middle" y="19">'+shortName+'</text>' :
        G.buildingModel(n);
      const targetMark = !edit && !decorative && beat.beat === 'transit' && n.id === target && (itinerary || ['travel','handle','finish','idle','focus'].includes(s.phase));
      return '<g class="map-node '+cls+'" transform="translate('+Number(n.x)+' '+Number(n.y)+')"'+ap+drag+' data-goal="'+(n.id===(itinerary?target:trip?.destination))+'" data-target="'+(n.id===target)+'"><title>'+name+'</title><g class="node-model">'+content+'</g>'+(risky||targetMark?'<g class="target-sight'+(trip?.isReturnHome?' is-return-home':'')+'" transform="translate(0 '+(flat?-13:top-9)+')"><circle class="target-outer" r="13" stroke-dasharray="14 6"/><path class="target-inner" d="M-8-3v-5h5m6 0h5v5m0 6v5H3m-6 0h-5V3"/></g>':'')+((selected||landing)?lock:'')+'</g>';
    }).join('');
    const grid = flat ? 'M0 0H32V16' : 'M0 0L32 16M32 0L0 16';
    const plate = flat ? '<rect x="4" y="6" width="384" height="220" fill="url(#'+prefix+'-grid)" stroke="#596461"/>' :
      '<path d="M8 123L168 17 378 86 378 142 175 231 8 179Z" fill="#242d30" stroke="#515b5c"/><path d="M8 120L168 14 378 83 378 139 175 228 8 176Z" fill="url(#'+prefix+'-grid)" stroke="#75807e"/>';
    const arrows=['walk','bike','snow'].map(id=>'<marker id="'+prefix+'-arrow-'+id+'" class="wire-arrow mode-'+id+'" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="4" markerHeight="4" orient="auto"><path d="M0 0L10 5L0 10Z"/></marker>').join('');
    const body = '<defs><pattern id="'+prefix+'-grid" width="32" height="16" patternUnits="userSpaceOnUse"><path d="'+grid+'" fill="none" stroke="#525c60" stroke-width=".55"/></pattern><pattern id="'+prefix+'-stripe" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="#242427"/><rect width="3" height="6" fill="#ff714a"/></pattern>'+arrows+'</defs>'+plate+roads+'<g class="route-hit-layer">'+routeHits+'</g>'+labels+buildings
      +'<g class="power-net map-display-layer">'+power+'</g>'+callouts+'<g class="map-display-layer">'+wirePills+badges+dayBadges+'</g>';
    const boardTop = Math.min(-22, (beaconBounds?.[1] ?? 0) - 4);
    const viewBox = visibleIds && shown.length ? filteredViewBox(extent) : '0 '+boardTop+' 392 '+(236 - boardTop);
    return {body,viewBox};
  }
  function filteredViewBox(points) {
    const xs=points.map(p=>p[0]), ys=points.map(p=>p[1]);
    const left=Math.min(...xs)-10, top=Math.min(...ys)-10;
    const right=Math.max(...xs)+10, bottom=Math.max(...ys)+10;
    const width=Math.max(196,right-left), height=Math.max(129,bottom-top);
    return [(left+right-width)/2,(top+bottom-height)/2,width,height].join(' ');
  }
  function buildingCallouts(nodes,extent,beaconBounds) {
    const overlaps=(a,b)=>a[0]<b[2]&&a[2]>b[0]&&a[1]<b[3]&&a[3]>b[1];
    const obstacles = nodes.map(n=>{
      const {w,d}=baseDimensions(n);
      if(n.modelSpec?.parts?.length)return [n.x-90,n.y-98,n.x+90,n.y+46];
      return [n.x-w-d,n.y-(w+d)/2-(Number(n.h)||22)-6,n.x+w+d,n.y+(w+d)/2];
    });
    obstacles.forEach(([x1,y1,x2,y2])=>extent.push([x1,y1],[x2,y2]));
    if (beaconBounds) obstacles.push(beaconBounds);
    let markup='';
    for (const n of nodes) {
      const name = Array.from(n.name), short = name.length>7 ? name.slice(0,6).join('')+'…' : n.name;
      const title=String(n.code)+' '+short, width=Array.from(title).reduce((sum,char)=>sum+(/[^\x00-\xff]/.test(char)?6:4),8);
      const {w,d}=baseDimensions(n), top=n.y-(w+d)/2-(Number(n.h)||22)-6;
      const candidates=[];
      for (const offset of [0,9,18,27,36,45,54]) {
        candidates.push([n.x-width/2,top-12-offset],[n.x+w+d+3+offset,n.y-26],
          [n.x-w-d-width-3-offset,n.y-26],[n.x-width/2,n.y+(w+d)/2+4+offset],
          [n.x+w+d/2,top-12-offset],[n.x-d-w/2-width,top-12-offset]);
      }
      const position=candidates.find(([x,y])=>x>=1&&y>=-21&&x+width<=391&&y+9<=235
        && !obstacles.some(box=>overlaps([x-1,y-1,x+width+1,y+10],box)));
      if (!position) continue;
      const [x,y]=position;
      obstacles.push([x,y,x+width,y+9]);
      extent.push([x,y],[x+width,y+9]);
      markup+='<g class="map-callout"><path d="M'+n.x+' '+(n.y-(Number(n.h)||22)-4)+' L'+(x+width/2)+' '+(y+4.5)+'"/><rect x="'+x+'" y="'+y+'" width="'+width+'" height="9"/><text x="'+(x+4)+'" y="'+(y+6.5)+'"><tspan>'+esc(n.code)+'</tspan> '+esc(short)+'</text></g>';
    }
    return '<g class="map-display-layer">'+markup+'</g>';
  }
  function modeBadgeText(modeId) {
    return ({ walk: 'WALK', bike: 'BIKE', snow: 'SNOW', ebike: 'E-BIKE' }[modeId] || String(modeId || 'WALK').toUpperCase());
  }
  function renderTransitLine(trip, route, itinerary, beat) {
    const s = G.state, nowMin = G.nowMinutes ? G.nowMinutes() : 0;
    const legs = route?.legs || [];
    const originId = itinerary ? itinerary.origin : (trip?.departFrom || s.position || campus().origin);
    const originNode = node(originId);
    const isResidentOnly = !itinerary && beat.beat === 'resident';
    const isReturnHome = Boolean(trip?.isReturnHome), isFreeErrand = !itinerary && route.isFreeErrand;
    const isBlock = trip?.targetKind === 'block';
    const unmapped = !itinerary && Boolean(trip?.destinationUnmapped);
    const incomplete = !itinerary && !Number.isFinite(route.duration);
    const totalTravel = isFreeErrand ? route.remainingTravelMin : isResidentOnly ? 0 : Math.ceil(legs.reduce((sum, leg) => sum + leg.duration, 0));
    const totalHandle = isFreeErrand ? route.remainingHandleMin : itinerary || isResidentOnly ? 0 : route.handling;
    const totalMin = isReturnHome || isFreeErrand ? route.remainingMin : totalTravel + totalHandle;
    const activeLeg = itinerary?.legs.find(leg => leg.toItem === beat.activeItem);
    const departure = trip?.isFutureDay ? trip.preview.start : Math.max(nowMin, trip?.preview?.start ?? 0);
    const arrivalClock = (start, duration) => G.time((start + Math.ceil(duration)) % 1440);
    const status = itinerary
      ? !itinerary.items.length ? '无日程' : beat.beat === 'resident' ? '◉ ' + beat.label
        : itinerary.isoDate > itinerary.todayIso ? '行程预览' : itinerary.isoDate < itinerary.todayIso ? '日程归档'
        : activeLeg ? '本段预计 ' + arrivalClock(nowMin, activeLeg.duration) + ' 到达' : '待出发'
      : isReturnHome ? G.returnHomeEta(route)
      : unmapped ? '下节课待入图' : isResidentOnly ? '◉ ' + beat.label
      : isFreeErrand && (route.stops.length || trip.destination) ? G.freeErrandEta(route, trip) : incomplete ? '路线中断'
      : totalMin > 0 ? '预计 ' + arrivalClock(departure, totalMin) + ' 到达' : '原地驻留';
    const marginText = itinerary
      ? itinerary.isoDate + ' · ' + itinerary.label + '（' + itinerary.items.length + ' 项）'
      : isReturnHome || isFreeErrand ? '' : incomplete ? (legs.length ? '仅统计已入图路段' : '')
      : isResidentOnly ? ''
      : Number.isFinite(route?.margin)
      ? '到课余量 ' + (route.margin >= 0 ? '+' : '') + route.margin + ' 分'
      : '自由出行时段';

    const ribbonParts = [];
    if (!isResidentOnly) {
      for (const leg of legs) {
        if (leg.from !== leg.to) {
          ribbonParts.push('<span class="transit-chip mode-'+modeClass(leg.modeId)+'">'+esc(modeBadgeText(leg.modeId))+' '+displayMin(Math.ceil(leg.duration))+'m</span>');
        }
        if (!itinerary) {
          const stop = route.stops[leg.index];
          if (stop) {
            const stInfo = route?.stationTimes?.[G.tripStopId(stop)];
            const hMin = (stop.estHandleMin || 0) + (stInfo?.estQueueMin || 0);
            if (hMin > 0) ribbonParts.push('<span class="transit-chip is-handle">办理 '+hMin+'m</span>');
          }
        }
      }
    }

    const itineraryReturnTail = itinerary?.items?.length ? (() => { const last=itinerary.items.reduce((latest,item)=>!latest||item.endMin>latest.endMin?item:latest,null); const home=G.homeOrigin(); if(!home||!last||last.nodeId===home.id)return null; const mode=G.state.modes?.find(item=>item.id===G.state.routeLegModes?.[G.legKey(last.nodeId,home.id)])||G.activeMode(); return Math.ceil(G.directLegEstimate(last.nodeId,home.id,mode).duration); })() : null;
  const summaryHead = '<div class="transit-summary">'
      + '<div class="transit-summary-top"><span class="eyebrow">'+(isReturnHome?'// RETURN HOME · 返程直连':isFreeErrand&&!isBlock?'// FREE ERRAND · 自由顺路':'// TRANSIT LINE / '+(itinerary?'\u5168\u65e5\u901a\u884c'+(itineraryReturnTail!==null?'\uff08\u4e0d\u542b\u8fd4\u5bdd '+itineraryReturnTail+' \u5206\uff09':''):'\u672c\u6bb5\u52a8\u7ebf'))+'</span>'
      + '<span class="transit-eta">'+esc(status)+'</span></div>'
      + '<div class="transit-summary-main">'
      + '<strong>'+(incomplete && !legs.length ? '—' : displayMin(totalMin))+'<small>MIN</small></strong>'
      + '<div class="transit-summary-meta">'+(incomplete && !legs.length ? '' : '<span>'+(itinerary?'全日通行 ':'通行 ')+displayMin(isReturnHome?totalMin:totalTravel)+' 分'+(!isReturnHome&&(isFreeErrand||totalHandle) ? ' │ 办理 '+displayMin(totalHandle)+' 分' : '')+'</span>')
      + (marginText ? '<small class="'+(!itinerary && !isResidentOnly && G.critical(route)?'is-alert':'')+'">'+esc(marginText)+'</small>' : '')+'</div>'
      + '</div>'
      + (ribbonParts.length ? '<div class="transit-ribbon">'+ribbonParts.join('<i aria-hidden="true">→</i>')+'</div>' : '')
      + '</div>';

    if (itinerary && !itinerary.items.length) {
      return '<div class="transit-line" data-beat="empty">'+summaryHead
        + '<div class="transit-empty"><span class="transit-dot is-resident">◉</span><div><b>'+esc(originNode?.name || '当前位置')+'</b><small>当天没有已绑定楼宇的线下日程</small></div></div></div>';
    }

    const spaces = itinerary && G.itinerarySpaces?.(itinerary);
    const renderLegConnector = (leg, stateCls) => {
      const rail = modeClass(leg.modeId);
      const same = leg.from === leg.to;
      const details = same
        ? '<span class="transit-same-floor">同楼直转 · 0 分</span><span class="transit-leg-edit">方式 ›</span>'
        : '<span class="transit-leg-mode">'+esc(modeBadgeText(leg.modeId))+'</span><b>'+displayMin(Math.ceil(leg.duration))+' 分</b>'
          +'<small>'+esc(legSourceLabel(leg.source))+'</small><span class="transit-leg-edit">改时 / 方式 ›</span>';
      return '<li class="transit-leg-item '+(same?'is-same ':'')+stateCls+'"><span class="transit-rail"><i class="rail-seg mode-'+(same?'same':rail)+'"></i></span>'
        +'<button type="button" class="transit-leg-btn mode-'+rail+'" data-action="leg-mode" data-value="'+esc(leg.key)+'">'+details+'</button>'+(itinerary?G.dayLegPlanButton?.(itinerary,leg,spaces)||'':'')+'</li>';
    };

    if (isResidentOnly) {
      const rn = node(beat.nodeId) || originNode;
      const activeCourse = G.activeCourse?.();
      const sub = s.phase === 'class' || (s.phase === 'idle' && activeCourse)
        ? (activeCourse ? activeCourse.name + ' · ' + activeCourse.start + '–' + activeCourse.end : '上课安静态')
        : s.phase === 'handle' ? (G.currentTripStop(trip)?.action || '正在办理中')
        : s.phase === 'focus' ? (s.focus?.title || '本地专注中')
        : isBlock && trip.targetEvent ? trip.targetTitle + ' · ' + G.blockTripCountdown(trip, nowMin)
        : unmapped ? (trip.destinationLabel || '目的地尚未录入')
        : incomplete ? '当前位置驻留 · 无法计算通行时间'
        : trip?.noClassToday ? '今日已无后续课程 · 静默停靠' : '当前位置已就位 · 无需通勤';
      const homeEntry = s.phase==='idle'&&trip.noClassToday?G.returnHomeButton(true):'';
      return '<div class="transit-line" data-beat="resident">'+summaryHead
        + '<ol class="transit-track"><li class="transit-node is-resident">'
        + '<span class="transit-rail"><span class="transit-dot is-resident">◉</span></span>'
        + '<button type="button" class="transit-card" data-action="node" data-value="'+esc(rn?.id || '')+'">'
        + '<span class="transit-card-top"><b><span class="transit-code">'+esc(rn?.code || '')+'</span> '+esc(rn?.name || '当前建筑')+'</b><span class="transit-pill is-signal">'+esc(beat.label || '当前驻留')+'</span></span>'
        + '<small>'+esc(sub)+'</small></button></li></ol>'
        + (homeEntry?'<div class="transit-return-actions">'+homeEntry+'</div>':'')+'</div>';
    }

    const rows = [];

    if (originNode) {
      rows.push('<li class="transit-node is-origin"><span class="transit-rail"><span class="transit-dot is-origin">S</span><i class="rail-tail"></i></span>'
        + '<button type="button" class="transit-card" data-action="node" data-value="'+esc(originNode.id)+'">'
        + '<span class="transit-card-top"><b><span class="transit-code">'+esc(originNode.code || '')+'</span> '+esc(originNode.name)+'</b><span class="transit-pill">出发起点</span></span>'
        + '</button></li>');
    }

    if (itinerary) {
      const lastItem = itinerary.items.reduce((latest, item) => !latest || item.endMin > latest.endMin ? item : latest, null);
      const home = G.homeOrigin();
      const hasReturnTail = home && lastItem && lastItem.nodeId !== home.id;
      legs.forEach((leg) => {
        const item = leg.toItem, targetNode = node(item.nodeId);
        const isResident = beat.beat === 'resident' && leg.state === 'active';
        const legState = isResident ? 'is-done' : 'is-'+leg.state;
        rows.push(renderLegConnector(leg, legState));
        const dotText = isResident ? '◉' : (item.state === 'done' ? '✓' : String(leg.index + 1).padStart(2, '0'));
        const nodeState = isResident ? 'is-resident' : 'is-'+item.state;
        const rightTag = isResident ? '<span class="transit-pill is-signal">'+esc(beat.label || '进行中')+'</span>'
          : item.room ? '<span class="transit-pill">'+esc(item.room)+'</span>'
          : item.state === 'done' ? '<span class="transit-pill is-done">已完成</span>' : '';
        rows.push('<li class="transit-node '+nodeState+'"><span class="transit-rail"><span class="transit-dot '+nodeState+'">'+dotText+'</span>'+(leg.index < legs.length - 1 || hasReturnTail ? '<i class="rail-tail'+(leg.index===legs.length-1?' is-return-tail':'')+'"></i>' : '')+'</span>'
          + '<button type="button" class="transit-card" data-action="node" data-value="'+esc(item.nodeId)+'">'
          + '<span class="transit-card-top"><b><span class="transit-code">'+esc(targetNode?.code || '')+'</span> '+esc(targetNode?.name || '校园建筑')+'</b>'+rightTag+'</span>'
          + '<small>'+esc(G.time(item.startMin)+'–'+G.time(item.endMin)+' │ '+item.title)+'</small></button></li>');
      });
      if (hasReturnTail) {
        const key = G.legKey(lastItem.nodeId, home.id);
        const mode = s.modes?.find(item => item.id === s.routeLegModes?.[key]) || G.activeMode();
        const tail = { ...G.directLegEstimate(lastItem.nodeId, home.id, mode), key, from: lastItem.nodeId, to: home.id, modeId: mode.id };
        const ready = itinerary.isoDate === itinerary.todayIso && nowMin >= lastItem.endMin && s.position === lastItem.nodeId;
        const start = ready ? Math.max(nowMin, lastItem.endMin) : lastItem.endMin;
        const dorm = G.homeIsDorm(home);
        const eta = Number.isFinite(tail.duration)
          ? '预计 '+G.returnHomeClock(start+Math.ceil(tail.duration))+' '+(dorm?'归寝':'抵达') : '返程路线中断';
        rows.push(renderLegConnector(tail, 'is-return-tail'));
        rows.push('<li class="transit-node is-return-tail"><span class="transit-rail"><span class="transit-dot" aria-hidden="true">⌂</span></span>'
          + '<div class="transit-return-tail"><b>⌂ '+(dorm?'返寝':'返程')+' · '+esc(home.name)+'</b><small>'+esc(eta)+'</small>'
          + (ready && G.returnHomeOrigin()?G.btn('return-home-start','⌂ '+(dorm?'返寝':'返程')+'出发 →','','secondary return-home-button'):'')
          + '</div></li>');
      }
    } else {
      const firstMove = legs.find(leg => leg.steps.length);
      legs.forEach((leg) => {
        const stop = route.stops[leg.index];
        const targetNode = node(leg.to);
        const isGoal = !stop && leg.to === trip?.destination;
        const isCurrentTarget = leg === firstMove;
        if (!isBlock || !isGoal || leg.from !== leg.to) rows.push(renderLegConnector(leg, isCurrentTarget ? 'is-active' : 'is-upcoming'));
        const dotText = isGoal ? 'G' : String(leg.index + 1).padStart(2, '0');
        const stInfo = stop ? route?.stationTimes?.[G.tripStopId(stop)] : null;
        const rightBadge = stop
          ? (stop.pickupCode ? '<span class="transit-pill is-code">'+esc(stop.credential||'取件码')+' '+esc(stop.pickupCode)+'</span>' : '<span class="transit-pill">办理 '+(stInfo?.estHandleMin || 0)+'m'+(stInfo?.estQueueMin?' · 排队 '+stInfo.estQueueMin+'m':'')+'</span>')
          : '<span class="transit-pill'+(isCurrentTarget?' is-signal':'')+'">'+esc((isReturnHome?'返程终点':isBlock?'日程积木':trip?.nextClassRoom) || '终点')+'</span>';
        const subText = stop ? stop.action : (isReturnHome ? G.returnHomeEta(route)
          : isBlock ? [G.time(trip.targetStartMin), trip.targetTitle].join(' │ ')
          : trip?.nextClassName ? (trip.nextClassTime ? trip.nextClassTime + ' │ ' : '') + trip.nextClassName : '目标教学楼');
        rows.push('<li class="transit-node '+(isCurrentTarget ? 'is-active' : 'is-upcoming')+'"><span class="transit-rail"><span class="transit-dot '+(isCurrentTarget ? 'is-active' : 'is-upcoming')+'">'+dotText+'</span>'+(leg.index < legs.length - 1 ? '<i class="rail-tail"></i>' : '')+'</span>'
          + '<button type="button" class="transit-card" data-action="node" data-value="'+esc(leg.to)+'">'
          + '<span class="transit-card-top"><b><span class="transit-code">'+esc(targetNode?.code || '')+'</span> '+esc(targetNode?.name || '目标建筑')+'</b>'+rightBadge+'</span>'
          + '<small>'+esc(subText || '')+'</small></button></li>');
      });
    }

    return '<div class="transit-line" data-beat="'+esc(beat.beat)+'">'+summaryHead+'<ol class="transit-track">'+rows.join('')+'</ol></div>';
  }
  function svg(prefix, edit=false, decorative=false, flat=graph(), itinerary=null, context=null) {
    const scene = mapScene(prefix,edit,decorative,flat,itinerary,context);
    return '<svg class="map-svg '+(flat?'graph-view':'iso-view')+'" viewBox="'+scene.viewBox+'" '+(edit?'data-editor-map="true" ':'')+'role="'+(decorative?'img':'group')+'" aria-label="'+esc(campus().name)+(flat?' 2D 平面图':' 等轴测校园沙盘')+'">'+scene.body+'</svg>';
  }
  G.mapViewSwitch = (edit=false) => '<div class="map-view-switch" role="group" aria-label="地图视图">'+[['iso','2.5D 沙盘'],['graph', edit ? '2D 平面' : '2D 线路']].map(([id,label]) => '<button type="button" aria-pressed="'+(graph()===(id==='graph'))+'" data-action="map-view" data-value="'+id+'">'+label+'</button>').join('')+'</div>';
  G.mapScopeSwitch = () => {
    const cur = G.state.mapScope || 'all';
    const {isoDate,todayIso,label} = G.mapScheduleDate();
    const dayScope = isoDate===todayIso?'今日日程':label+'日程';
    return '<div class="map-scope-switch" role="group" aria-label="地图日程范围">'+[['all','全校'],['week','本周上课'],['today',dayScope]].map(([id,label]) => '<button type="button" class="'+(cur===id?'selected':'')+'" aria-pressed="'+(cur===id)+'" data-action="map-scope" data-value="'+id+'">'+label+'</button>').join('')+'</div>';
  };
  G.mapModeSelector = () => '<div class="map-modes">'+G.segment('mode',G.state.modes.map(m => [m.id,esc(m.short || m.name)]),G.activeMode().id)+'</div>';
  G.map = (edit=false, itinerary=!edit&&G.state.mapRouteView==='day'?G.dayItinerary():null) => {
    const c = campus(), trip = edit || itinerary ? null : G.trip({preview:true}), route = edit ? null : itinerary || G.route(trip);
    const beat = !edit ? computeMapBeat(trip, route, itinerary) : { beat: 'edit' };
    const isTransit2d = !edit && graph();
    const visibleIds = isTransit2d ? null : computeVisibleNodeIds(c, trip, route, edit, false, itinerary);
    const scope = G.state.mapScope || 'all';
    const lineLegs = isTransit2d && (itinerary || beat.beat !== 'resident') ? route.legs : [];
    const lineNodes = isTransit2d
      ? new Set([itinerary?.origin || beat.nodeId, ...lineLegs.flatMap(leg => [leg.from, leg.to])].filter(id => node(id)))
      : null;
    const shownNodes = lineNodes ? lineNodes.size : visibleIds ? c.nodes.filter(n => visibleIds.has(n.id)).length : c.nodes.length;
    const shownLinks = edit
      ? c.edges.filter(e => editorShowsEdge(e, graph(), G.editorState().tool)
        && (!visibleIds || (visibleIds.has(e.from) && visibleIds.has(e.to)))).length
      : (isTransit2d ? lineLegs : visibleRouteWires(route, itinerary, beat)).filter(leg => leg.from !== leg.to).length;
    const missingCnt = visibleIds && G.unmappedScheduleBuildings ? G.unmappedScheduleBuildings(scope).length : 0;
    const scopeTag = visibleIds && scope === 'today' ? G.mapScheduleDate().label+' · ' : visibleIds && scope === 'week' ? 'WEEK · ' : '';
    const canWire=!edit&&!itinerary&&!isTransit2d&&G.state.page==='trip'&&G.state.phase!=='class';
    const wireBar=canWire?'<div class="map-map-toolbar'+(G.state.wireMode?' is-wiring':'')+'">'+(G.state.wireMode?'<span class="wire-hint">在沙盘点选途经建筑，点击撤回上一步</span><div class="wire-actions">'+G.btn('wire-clear','清空','','wire-mini-btn')+G.btn('wire-done','完成','','wire-mini-btn accent')+'</div>':'<span class="wire-hint">'+(shownLinks?'点击电线修改实测时间与通行方式':'当前暂无待行路段 · 可切至「全日动线」查看某日路线，或到「我的 → 校园地图」编辑路网')+'</span>'+G.btn('wire-toggle','开始拉线排程','','wire-mini-btn accent'))+'</div>':'';
    const lockedEdges = c.edges.filter(e => e.manualWalk === true).length;
    const durText=edit?(lockedEdges?'编辑画布 · 实测 '+lockedEdges+' 路':'编辑画布'):itinerary?itinerary.label+' · '+itinerary.items.length+' 项日程':trip.destinationUnmapped?'下节课待入图':beat.beat==='resident'?beat.label:Number.isFinite(route.duration)?'通行 '+route.duration+' 分':'路线中断';
    const bodyHtml = isTransit2d
      ? renderTransitLine(trip, route, itinerary, beat)
      : svg(edit?'setup-map':'trip-map',edit,false,graph(),itinerary,{trip,route});
    return '<div class="topo'+(isTransit2d?' is-transit':'')+'" data-risk="'+(!itinerary&&beat.beat==='transit'&&G.critical(route)?'critical':'nominal')+'"><div class="map-caption"><b>'+esc(c.school+' · '+c.name)+'</b><span>'+(isTransit2d?'2D TRANSIT LINE':graph()?'2D PLANAR · MIN':'AXONOMETRIC VIEW')+'</span></div>'+wireBar+bodyHtml+'<div class="map-meta"><span>'+scopeTag+String(shownNodes).padStart(2,'0')+(visibleIds?'/'+String(c.nodes.length).padStart(2,'0'):'')+' NODES │ '+String(shownLinks).padStart(2,'0')+' LINKS'+(missingCnt?' │ 待补 '+missingCnt:'')+'</span><span data-map-duration>'+durText+'</span></div></div>';
  };
  G.refreshEditorMap = svg => {
    const c = campus(), lockedEdges = c.edges.filter(e => e.manualWalk === true).length;
    svg.innerHTML = mapScene('setup-map',true,false,graph()).body;
    const frame = svg.closest('.topo');
    frame.dataset.risk = 'nominal';
    frame.querySelector('[data-map-duration]').textContent = lockedEdges ? '编辑画布 · 实测 '+lockedEdges+' 路' : '编辑画布';
  };
  G.campusArt = () => svg('atlas-map',false,true,false);
  function routeChips(action, label, options, selected) {
    return '<div class="map-route-chips" role="group" aria-label="'+label+'">'+options.map(([id,name]) =>
      '<button type="button" data-action="'+action+'" data-value="'+id+'" aria-pressed="'+(selected===id)+'">'+name+'</button>'
    ).join('')+'</div>';
  }
  G.mapSection = (itinerary=G.state.mapRouteView==='day'?G.dayItinerary():null, content='') => {
    const open = Boolean(G.state.mapOpen);
    const dateOptions = [
      ['today','今日'], ['tomorrow','明日'], ['selected','课表所选日']
    ];
    const dateTarget = G.state.dayRouteTarget || 'selected';
    const dateLabel = dateOptions.find(([id]) => id === dateTarget)?.[1] || '课表所选日';
    const status = itinerary ? '全日动线 · '+dateLabel : G.currentRoutePreview()?'顺路预览':G.state.returnHome?'返程顺路':'本段动线';
    const switches = routeChips('map-route-view','动线视图',[['leg','本段动线'],['day','全日动线']],itinerary?'day':'leg')
      +(itinerary?routeChips('day-route-target','动线日期',dateOptions.map(([id,label]) =>
        [id,id==='selected'?label+'（'+G.dayRouteDate('selected').label+'）':label]
      ),dateTarget):'');
    return '<section class="accordion map-fold'+(open?' is-open':'')+'">'
      +'<div class="map-title"><button class="accordion-head" data-action="map-toggle" aria-expanded="'+open+'" aria-controls="route-map-content">'
      +'<span>'+G.icon('map')+' 校园沙盘</span><small class="map-fold-status">'+status+'</small>'+G.icon('chev',16,'fold-arrow')+'</button></div>'
      +'<div class="fold-grid" id="route-map-content" '+(open?'':'inert')+'><div class="fold-clip"><div class="accordion-body">'
      +switches+G.mapViewSwitch(false)+(graph()?'':G.mapScopeSwitch())+G.mapModeSelector()+G.map(false,itinerary)
      +(open?content:'')+'</div></div></div></section>';
  };
  function buildingSchedule(building){
    const date=G.localTodayIso(),{week,day}=G.weekDayFromIso(date),campusId=campus().id;
    const events=G.visibleEvents().filter(event=>event.nodeId===building.id);
    const byId=new Map(events.map(event=>[event.id,event]));
    const rows=(label,items)=>'<h4>'+label+'</h4>'+(items.join('')||'<p>无</p>');
    const classes=G.courses(day,week,date).filter(course=>course.nodeId===building.id)
      .map(course=>'<p>'+esc(course.start+'–'+course.end+' · '+course.name+(course.cancelled?' · 已停课':''))+'</p>');
    const placed=G.state.placed.filter(block=>block.date===date&&byId.has(block.eventId)&&(!block.campusId||block.campusId===campusId)&&block.status!=='bumped')
      .sort((a,b)=>a.start-b.start)
      .map(block=>'<p>'+esc(G.time(block.start)+'–'+G.time(block.start+block.duration)+' · '+byId.get(block.eventId).title+(block.status==='done'?' · 已完成':' · 已排'))+'</p>');
    const returnHome=G.trip({preview:true}).isReturnHome;
    const pending=events.filter(event=>!event.completed&&event.lastCompletedDate!==date&&G.remaining(event.id,date)>0)
      .map(event=>'<p>'+esc(event.title)+'</p>'+(returnHome
        ?G.btn('return-home-add-event','切换返程待办',event.id,'secondary return-home-button')
        :event.type==='errand'?G.btn('building-route-event','加入本段顺路',event.id,'tertiary'):'')+G.btn('schedule-event','去课表排程',event.id,'tertiary'));
    return rows('今日课程',classes)+rows('今日积木',placed)+rows('待排事件',pending);
  }
  G.showNode = (id, edit=false) => {
    const n = node(id);
    if (!n) return;
    const canMerge = edit && (campus().nodes || []).length > 1;
    G.sheet(n.code,esc(n.name),'<div class="detail-row">开放时间 <b>'+esc(n.open || '待补充')+'</b></div><div class="detail-row">高峰排队 <b>'+esc(n.peakQueue || '待采样')+'</b></div><p>别名 │ '+esc((n.aliases||[]).join('、')||'无')+'</p>'+(edit?G.primary('building-edit','编辑建筑',id)+(canMerge?G.btn('building-merge-start','⇄ 并入已有建筑（归为楼内教室）',id,'secondary'):'')+G.btn('building-delete','删除建筑',id,'text-btn'):buildingSchedule(n)));
  };
  Object.assign(G.actions,{
    'building-route-event':id=>{
      if(G.trip({preview:true}).isReturnHome)return G.actions['return-home-add-event'](id);
      const event=G.visibleEvents().find(item=>item.id===id);
      if(!event||event.type!=='errand'||event.completed||!node(event.nodeId))return;
      G.updateEventRouteIntent(event,event,true);
      G.syncActiveRouteStops?.();
      G.state.mapRouteView='leg';
      G.close();
      G.refreshAfterChange();
      G.toast('已加入本段顺路');
    },
    'return-home-add-event':id=>{
      const event=G.visibleEvents().find(item=>item.id===id);
      if(!event||event.completed||!G.trip({preview:true}).isReturnHome)return;
      G.close();
      G.toggleReturnHomeStop(event.nodeId,event.id);
    },
    'map-toggle': (_,e,button) => {
      G.state.mapOpen=!G.state.mapOpen;
      if(G.state.page==='trip')G.render();
      else G.setFold(button,G.state.mapOpen);
      G.persist();
    },
    'map-route-view': id => {
      if (!['leg','day'].includes(id)) return;
      Object.assign(G.state,{mapRouteView:id,mapOpen:true,wireMode:false});
      if(id==='day')G.state.routeWindow=null;
      G.render();
    },
    'day-route-target': id => {
      if (!['today','tomorrow','selected'].includes(id)) return;
      Object.assign(G.state,{dayRouteTarget:id,mapOpen:true});
      G.render();
    },
    'map-view': id => {
      G.state.mapView=id==='graph'?'graph':'iso';
      if(graph())G.state.wireMode=false;
      G.render();
    },
    'map-scope': id => { G.state.mapScope=(['all','week','today'].includes(id)?id:'all'); G.render(); },
    mode: id => {
      if (!G.state.modes.some(m => m.id===id)) return;
      G.state.rain=id==='snow';
      G.state.mode=id;
      if (typeof G.onSelectMobility === 'function') G.onSelectMobility(id);
      G.render();
    },
    edge: id => G.openEdgeSheet(id),
    'leg-mode': key => G.openRouteLegSheet(key),
    'leg-mode-select':(mode)=>{
      const key=G.state.selectedRouteLeg;
      if(!key)return;
      if(!G.state.routeLegModes)G.state.routeLegModes={};
      if(mode)G.state.routeLegModes[key]=mode;else delete G.state.routeLegModes[key];
      G.persist();G.render();G.openRouteLegSheet(key);
    },
    node: id => {
      if(!G.state.wireMode)return G.showNode(id);
      const trip=G.trip({preview:true}),campus=G.state.campus;
      if(trip.isReturnHome)return G.toggleReturnHomeStop(id);
      const building=node(id);if(!building)return;
      const pending=G.visibleEvents().filter(event=>event.type==='errand'&&!event.completed&&event.nodeId===id);
      const current=G.route(trip).stops.find(stop=>stop.nodeId===id);
      if(!current&&[trip.departFrom,trip.destination].includes(id))return G.toast('起点与终点由系统固定');
      let event=pending.find(item=>item.id===current?.eventId)||pending[0];
      if(event){
        G.setRouteStopIncluded(event.id,!current);
        G.syncActiveRouteStops?.();
        G.persist();G.render();G.toast(event.title+(current?' 已从本趟移出':' 已接入本趟'));
      }else{
        event={id:G.newId('route-stop'),title:'顺路经停 · '+building.name,type:'errand',typeLabel:'顺路办理',duration:5,units:1,priority:'MID',completed:false,nodeId:id,campusId:campus.id};
        G.saveRouteEvent(event,{includeRoute:true,toast:'5 分钟顺路经停已加入本趟'});
      }
    }
  });
  G.toggleReturnHomeStop=(nodeId,eventId)=>{
    const trip=G.trip(),s=G.state,building=node(nodeId);
    if(!trip.isReturnHome||!building)return;
    const stops=s.returnHome.stops,existing=stops.find(stop=>stop.nodeId===nodeId&&(!eventId||stop.eventId===eventId));
    if(!existing&&[trip.departFrom,trip.destination].includes(nodeId))return G.toast('起点与终点由系统固定');
    if(existing)s.returnHome.stops=stops.filter(stop=>stop!==existing);
    else stops.push({id:G.newId('return-stop'),nodeId,...(eventId?{eventId}:{})});
    G.syncReturnHomeStops();
    G.render();
    G.toast(building.name+(existing?' 已从返程撤回':' 已接入返程'));
  };
  function bikeSpeed() { return Number(G.state.modes?.find(mode => mode.id === 'bike')?.speedKmh) || 13.5; }
  function ensureDirectEdge(from, to, walkMin) {
    let edge = findDirectEdge(from, to);
    if (!edge) {
      const a = node(from), b = node(to);
      let id = 'pair-' + from + '-' + to;
      while ((campus().edges || []).some(e => e.id === id)) id += '-1';
      const baselineWalk = Number(walkMin) || G.edgeEstimate(from, to);
      edge = { id, from, to, walkMin: baselineWalk, bikeMin: +(baselineWalk * BASE_WALK_SPEED / bikeSpeed()).toFixed(1), manualWalk: false,
        attr: 'normal', label: (a?.name || from) + ' — ' + (b?.name || to) };
      campus().edges.push(edge);
    }
    return edge;
  }
  G.openRouteLegSheet = key => {
    const [from, to] = String(key || '').split('->');
    const a = node(from), b = node(to);
    if (!a || !b) return;
    G.state.selectedRouteLeg = key;
    const modeId = G.state.routeLegModes?.[key] || '';
    const effectiveMode = G.state.modes?.find(mode => mode.id === modeId) || G.activeMode();
    const modeOptions = [['', '跟随全局 · ' + (G.activeMode()?.name || '步行')], ...(G.state.modes || []).map(mode => [mode.id, mode.name || mode.short || modeBadgeText(mode.id)])];
    const modeField = '<div class="detail-row">该段通行方式<div class="leg-mode-options">'
      + modeOptions.map(([id,label])=>G.btn('leg-mode-select',esc(label),id,modeId===id?'selected':'tertiary')).join('')+'</div></div>';
    if (from === to) { G.sheet('ROUTE LEG · 同楼直转', esc(a.name), '<p>同楼直转 · 0 分</p>'+modeField); return; }
    const directEdge = findDirectEdge(from, to);
    const est = G.directLegEstimate(from, to, effectiveMode);
    const measured = directEdge?.manualWalk === true;
    const closed = Boolean(directEdge && isEdgeClosed(directEdge));
    const walkVal = directEdge ? travelTime(directEdge, effectiveMode) : Number(est.duration) || G.edgeEstimate(from, to);
    const weather = G.state.rain && effectiveMode.id !== 'snow' ? 1.28 : 1;
    const bikeBase = Number(directEdge?.bikeMin) || Number(est.walkMin || G.edgeEstimate(from,to)) * BASE_WALK_SPEED / bikeSpeed();
    const statusText = (measured ? '实测锁定' : '待校准基线') + ' · 步行基准 '+Number(directEdge?.walkMin || est.walkMin || G.edgeEstimate(from,to)).toFixed(1)+' 分 · '+effectiveMode.name+' '+Number(effectiveMode.speedKmh).toFixed(1)+' km/h';
    G.sheet('ROUTE LEG · 直连校时', esc(a.name) + ' → ' + esc(b.name),
      '<div class="edge-status '+(measured?'measured':'')+'">'+esc(statusText)+'</div>'+modeField+
      '<label>实测'+esc(effectiveMode.name)+'分钟数（保存后自动校准该两点）<div class="stepper"><button type="button" data-action="edge-step" data-value="-1" aria-label="减少一分钟">−1</button><input type="number" data-edge-walk="'+esc(key)+'" step="0.5" min="0.5" max="120" value="'+(+walkVal.toFixed(1))+'"><button type="button" data-action="edge-step" data-value="1" aria-label="增加一分钟">+1</button></div></label>'+
      '<small>天气系数 '+weather.toFixed(2)+' · 骑行基准 '+bikeBase.toFixed(1)+' 分</small><div class="row">'+G.btn('leg-walk-save','保存实测分钟',key,'primary')+G.btn('leg-walk-reset','恢复估算',key,'secondary')+'</div>'+
      '<label class="detail-row">含台阶 <input type="checkbox" data-leg-stairs="'+esc(key)+'" '+(directEdge?.attr==='stairs'?'checked':'')+'></label>'+G.btn('leg-toggle-close',closed?'恢复直连通行':'标记此直连绕行',key,closed?'secondary':'danger'));
  };
  G.openEdgeSheet=id=>{
    const edge=campus().edges.find(item=>item.id===id),a=edge&&node(edge.from),b=edge&&node(edge.to);if(!edge||!a||!b)return;
    if(edge.attr==='blocked'){
      edge.attr='normal';
      if(!G.state.closed.includes(id))G.state.closed.push(id);
    }
    G.state.selectedRoadId=id;
    const closed=G.state.closed.includes(id),measured=edge.manualWalk===true;
    G.sheet('ROAD LINK · '+esc(id),esc(a.name)+' ↔ '+esc(b.name),
      '<div class="edge-status '+(measured?'measured':'')+'">'+(measured?'实测锁定':'待校准基线')+'</div>'+ 
      '<label>实测步行分钟数<div class="stepper"><button type="button" data-action="edge-step" data-value="-1" aria-label="减少一分钟">−1</button><input type="number" data-edge-walk="'+esc(id)+'" step="0.5" min="0.5" max="120" value="'+Number(edge.walkMin||G.edgeEstimate(a.id,b.id))+'"><button type="button" data-action="edge-step" data-value="1" aria-label="增加一分钟">+1</button></div></label>'+ 
      '<div class="row">'+G.btn('edge-save','保存实测分钟',id,'primary')+G.btn('edge-reestimate','恢复默认 5 分',id,'secondary')+'</div>'+
      '<label class="detail-row">含台阶 <input type="checkbox" data-edge-stairs="'+esc(id)+'" '+(edge.attr==='stairs'?'checked':'')+'></label>'+ 
      G.btn('edge-close',closed?'恢复通行':'禁行',id,closed?'secondary':'danger'));
  };
  Object.assign(G.actions,{
    'wire-toggle':()=>{G.state.wireMode=!G.state.wireMode;G.trip();G.persist();G.render();},
    'wire-clear':()=>{
      const s=G.state,trip=G.trip({preview:true});
      if(trip.isReturnHome){
        s.returnHome.stops=[];
        G.syncReturnHomeStops();
      }else{
        for(const stop of G.route(trip).stops)G.setRouteStopIncluded(stop.eventId,false);
        G.syncActiveRouteStops?.();
      }
      G.persist();G.render();
    },
    'wire-done':()=>{G.state.wireMode=false;G.persist();G.render();G.toast('本趟途经点已更新');},
    'edge-step':value=>{const input=document.querySelector('[data-edge-walk]');if(input)input.value=String(Math.max(.5,Math.min(120,Number(input.value||0)+Number(value))));},
    'leg-walk-save':key=>{
      const [from,to]=String(key||'').split('->'),input=document.querySelector('[data-edge-walk]');
      if(!from||!to||!input)return;
      const measuredMin=Number(input.value);
      if(!Number.isFinite(measuredMin)||measuredMin<.5||measuredMin>120)return G.toast('请输入 0.5 至 120 分钟');
      const modeId=G.state.routeLegModes?.[key]||G.activeMode().id;
      const effectiveMode=G.state.modes?.find(mode=>mode.id===modeId)||G.activeMode();
      const edge=ensureDirectEdge(from,to,G.edgeEstimate(from,to));
      const weather=G.state.rain&&effectiveMode.id!=='snow'?1.28:1;
      const learned=campus().id==='jlu_south'&&edge.id==='e1'&&effectiveMode.id==='walk'&&G.state.proposals?.p1==='accepted'?.84:1;
      if(effectiveMode.id==='bike'||effectiveMode.id==='ebike'){
        const factor=effectiveMode.id==='bike'?bikeSpeed()/effectiveMode.speedKmh:.77*19/effectiveMode.speedKmh;
        edge.bikeMin=measuredMin/(factor*weather);
        edge.walkMin=edge.bikeMin*bikeSpeed()/BASE_WALK_SPEED;
      }else if(effectiveMode.id==='snow'){
        edge.walkMin=measuredMin/(1.28*3.6/effectiveMode.speedKmh);
        edge.bikeMin=edge.walkMin*BASE_WALK_SPEED/bikeSpeed();
      }else{
        edge.walkMin=measuredMin/((BASE_WALK_SPEED/effectiveMode.speedKmh)*learned*weather);
        edge.bikeMin=edge.walkMin*BASE_WALK_SPEED/bikeSpeed();
      }
      edge.manualWalk=true;
      const stairs=document.querySelector('[data-leg-stairs]');if(stairs)edge.attr=stairs.checked?'stairs':'normal';
      G.afterMapChange();G.close();G.persist();G.render();G.toast('已锁定 '+effectiveMode.name+' 实测 '+measuredMin+' 分');
    },
    'leg-walk-reset':key=>{
      const [from,to]=String(key||'').split('->'),edge=findDirectEdge(from,to);
      if(edge){edge.walkMin=G.edgeEstimate(edge.from,edge.to);edge.bikeMin=+(edge.walkMin*BASE_WALK_SPEED/bikeSpeed()).toFixed(1);edge.manualWalk=false;}
      G.afterMapChange();G.close();G.persist();G.render();G.toast('已恢复默认估算');
    },
    'leg-toggle-close':key=>{
      const [from,to]=String(key||'').split('->');
      if(!from||!to)return;
      const edge=ensureDirectEdge(from,to,G.edgeEstimate(from,to));
      const wasClosed=isEdgeClosed(edge);
      if (edge.attr === 'blocked') edge.attr = 'normal';
      G.state.closed=wasClosed?G.state.closed.filter(item=>item!==edge.id):[...(G.state.closed||[]),edge.id];
      G.afterMapChange();G.close();G.persist();G.render();
    },
    'edge-save':id=>{const edge=campus().edges.find(item=>item.id===id),input=document.querySelector('[data-edge-walk]');if(!edge||!input)return;const walk=Number(input.value);if(!Number.isFinite(walk)||walk<.5||walk>120)return G.toast('请输入 0.5 至 120 分钟');edge.walkMin=walk;edge.bikeMin=+(walk*BASE_WALK_SPEED/bikeSpeed()).toFixed(1);edge.manualWalk=true;G.commitEdgeChange(id);},
    'edge-reestimate':id=>{const edge=campus().edges.find(item=>item.id===id);if(!edge)return;edge.walkMin=G.edgeEstimate(edge.from,edge.to);edge.bikeMin=+(edge.walkMin*BASE_WALK_SPEED/bikeSpeed()).toFixed(1);edge.manualWalk=false;G.commitEdgeChange(id);},
    'edge-close':id=>{const wasClosed=G.state.closed.includes(id);G.state.closed=wasClosed?G.state.closed.filter(item=>item!==id):[...G.state.closed,id];G.commitEdgeChange(id);},
  });
  G.commitEdgeChange=id=>{const edge=campus().edges.find(item=>item.id===id),stairs=document.querySelector('[data-edge-stairs]');if(edge&&stairs)edge.attr=stairs.checked?'stairs':'normal';G.afterMapChange();G.close();G.persist();G.render();};
  document.addEventListener('change',event=>{
    const input=event.target;
    if(input.matches('[data-leg-stairs]')){
      const key=input.dataset.legStairs,[from,to]=String(key||'').split('->');
      if(!from||!to)return;
      const edge=ensureDirectEdge(from,to,G.edgeEstimate(from,to));
      edge.attr=input.checked?'stairs':'normal';
      G.afterMapChange();G.persist();G.render();G.openRouteLegSheet(key);
      return;
    }
    if(!input.matches('[data-edge-stairs]'))return;
    const id=input.dataset.edgeStairs,edge=campus().edges.find(item=>item.id===id);if(!edge)return;
    edge.attr=input.checked?'stairs':'normal';
    if(G.state.closed.includes(id)||edge.attr==='blocked')G.state.closed=[...new Set([...G.state.closed,id])];
    G.afterMapChange();G.persist();G.render();G.openEdgeSheet(id);
  });
})(window.SLOTGRID);


