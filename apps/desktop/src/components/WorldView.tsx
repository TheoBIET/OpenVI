import { ArrowLeft, Bookmark, Compass, MapPin, Mountain, Search, Sun, Trash2, Waves, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { Outcome } from '../lib/actions';
import { CELL, mapCell } from '../lib/map';
import type { MapPoints } from '../lib/mapScene';
import { forgetPlace, placeText, readPlace, savedPlaces, savePlace } from '../lib/savedPlaces';
import type { Picked, Weather, WorldHandle, WorldMode, WorldStatus } from '../lib/worldScene';
import { CaptureButtons } from './CaptureButtons';
import { CopyButton, SavedNote } from './copy';
import { Properties } from './preview';

const presets: [string, number][] = [
  ['Dawn', 6],
  ['Morning', 9],
  ['Noon', 12.5],
  ['Afternoon', 15.5],
  ['Sunset', 18.6],
  ['Night', 22.5],
];

const compass = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

/**
 * The world in 3D, flown through freely, in the spirit of CodeWalker: cells of the map stream in around the camera,
 * the rest of the city stands as points; an Environment panel sets the hour, the sea, the detail and the speed.
 */
export function WorldView({
  root,
  points,
  start,
  onBack,
  onFind,
}: {
  root: string;
  points: MapPoints;
  start: { x: number; y: number };
  onBack: () => void;
  onFind: (model: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const handle = useRef<WorldHandle | null>(null);
  const [status, setStatus] = useState<WorldStatus | null>(null);
  const [hour, setHour] = useState(10.5);
  const [water, setWater] = useState(true);
  const [speed, setSpeed] = useState(25);
  const [detail, setDetail] = useState(1);
  const [target, setTarget] = useState('');
  const [targetError, setTargetError] = useState<string | null>(null);
  const [mode, setMode] = useState<WorldMode>('lit');
  const [weather, setWeather] = useState<Weather>('clear');
  const [far, setFar] = useState(true);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [places, setPlaces] = useState(() => savedPlaces(root));
  const [saved, setSaved] = useState<Outcome | null>(null);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    let disposed = false;
    void import('../lib/worldScene').then(({ mountWorld }) => {
      if (disposed) return;
      handle.current = mountWorld(
        element,
        points,
        (column, row, size, detailOf) => mapCell(root, column, row, size, detailOf),
        setStatus,
        setPicked,
        start,
      );
    });
    return () => {
      disposed = true;
      handle.current?.dispose();
      handle.current = null;
    };
  }, [root, points, start]);

  useEffect(() => handle.current?.setTime(hour), [hour]);
  useEffect(() => handle.current?.setWater(water), [water]);
  useEffect(() => handle.current?.setSpeed(speed), [speed]);
  useEffect(() => handle.current?.setDetail(detail), [detail]);

  useEffect(() => handle.current?.setMode(mode), [mode]);
  useEffect(() => handle.current?.setWeather(weather), [weather]);
  useEffect(() => handle.current?.setFar(far), [far]);

  function teleport() {
    const place = readPlace(target);
    setTargetError(place ? null : 'Type x, y or x, y, z');
    if (place) handle.current?.teleport(place.x, place.y, place);
  }

  function keep() {
    const view = handle.current?.view();
    if (!view) return;
    const name = target.trim() && !readPlace(target) ? target.trim() : `${view.x.toFixed(0)}, ${view.y.toFixed(0)}`;
    setPlaces(savePlace(root, { name, ...view }));
    setTarget('');
  }

  const clock = `${String(Math.floor(hour)).padStart(2, '0')}:${String(Math.round((hour % 1) * 60) % 60).padStart(2, '0')}`;
  return (
    <main aria-label="World" className="relative flex min-w-0 flex-1">
      <div ref={host} className="absolute inset-0" />
      <div className="absolute top-3 left-3 flex max-w-[calc(100%-20rem)] flex-wrap items-center gap-2 rounded-md border border-border bg-card p-2 text-xs">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex h-6 items-center gap-1 rounded-sm px-1.5 text-foreground hover:bg-muted"
        >
          <ArrowLeft className="size-3.5" />
          Map
        </button>
        <span className="h-4 w-px bg-border" />
        <MapPin className="size-3.5 text-primary" />
        <input
          aria-label="Teleport to x, y"
          value={target}
          onChange={(event) => setTarget(event.target.value)}
          onKeyDown={(event) => event.key === 'Enter' && teleport()}
          placeholder="Teleport: x, y, z"
          title="Enter goes there; a name typed here names the place kept with the bookmark"
          className="h-6 w-40 rounded-sm border border-border bg-background px-2 font-mono text-foreground"
        />
        {targetError && <span className="text-destructive">{targetError}</span>}
        <button
          type="button"
          title="Keep this view (under the name typed, or its coordinates)"
          aria-label="Keep this view"
          onClick={keep}
          className="grid size-6 place-items-center rounded-sm text-foreground hover:bg-muted"
        >
          <Bookmark className="size-3.5" />
        </button>
        {status && (
          <CopyButton
            text={placeText(handle.current?.view() ?? { x: status.x, y: status.y, z: status.z, yaw: 0, pitch: 0 })}
            label="Copy this view, to paste in the box"
          />
        )}
        <CaptureButtons view={() => handle.current?.capturable ?? null} name="world" onDone={setSaved} />
        <SavedNote outcome={saved} className="max-w-72 text-muted-foreground" />
        {places.map((place) => (
          <span key={place.name} className="inline-flex h-6 items-center rounded-sm bg-secondary">
            <button
              type="button"
              title={placeText(place)}
              onClick={() => handle.current?.teleport(place.x, place.y, place)}
              className="h-6 max-w-40 truncate rounded-sm px-1.5 text-foreground hover:bg-muted"
            >
              {place.name}
            </button>
            <button
              type="button"
              aria-label={`Forget ${place.name}`}
              title="Forget this place"
              onClick={() => setPlaces(forgetPlace(root, place.name))}
              className="grid size-6 place-items-center text-muted-foreground hover:text-foreground"
            >
              <Trash2 className="size-3" />
            </button>
          </span>
        ))}
      </div>
      <aside
        aria-label="Environment"
        className="absolute top-3 right-3 w-64 rounded-md border border-border bg-card p-3 text-xs"
      >
        <header className="mb-2 flex items-center gap-2">
          <Sun className="size-3.5 text-primary" />
          <h2 className="font-title text-foreground">Environment</h2>
          <span className="ml-auto font-mono text-muted-foreground">{clock}</span>
        </header>
        <input
          aria-label="Time of day"
          type="range"
          min={0}
          max={24}
          step={0.1}
          value={hour}
          onChange={(event) => setHour(Number(event.target.value))}
          className="w-full accent-primary"
        />
        <div className="mt-2 grid grid-cols-3 gap-1">
          {presets.map(([label, value]) => (
            <button
              key={label}
              type="button"
              onClick={() => setHour(value)}
              className="h-6 rounded-sm bg-secondary text-muted-foreground hover:text-foreground"
            >
              {label}
            </button>
          ))}
        </div>
        <label className="mt-3 flex items-center gap-2 text-muted-foreground">
          <input
            type="checkbox"
            checked={water}
            onChange={(event) => setWater(event.target.checked)}
            className="accent-primary"
          />
          <Waves className="size-3.5" />
          Sea
        </label>
        <label
          className="mt-1 flex items-center gap-2 text-muted-foreground"
          title="The game's own stand-ins, kilometres out: loaded once what is near is there"
        >
          <input
            type="checkbox"
            checked={far}
            onChange={(event) => setFar(event.target.checked)}
            className="accent-primary"
          />
          <Mountain className="size-3.5" />
          Distant stand-ins
        </label>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <select
            aria-label="Weather"
            value={weather}
            onChange={(event) => {
              const next = event.target.value;
              setWeather(next === 'cloudy' || next === 'fog' ? next : 'clear');
            }}
            className="h-6 rounded-sm border border-border bg-background px-1 text-foreground"
          >
            <option value="clear">Clear</option>
            <option value="cloudy">Hazy</option>
            <option value="fog">Fog</option>
          </select>
          <select
            aria-label="Render mode"
            value={mode}
            onChange={(event) => {
              const next = event.target.value;
              setMode(next === 'clay' || next === 'wireframe' ? next : 'lit');
            }}
            className="h-6 rounded-sm border border-border bg-background px-1 text-foreground"
          >
            <option value="lit">Lit</option>
            <option value="clay">Clay</option>
            <option value="wireframe">Wireframe</option>
          </select>
        </div>
        <div className="mt-3 flex items-center gap-2 text-muted-foreground">
          Detail
          <button
            type="button"
            onClick={() => setDetail(Math.max(detail - 1, 1))}
            className="ml-auto size-6 rounded-sm bg-secondary text-foreground"
          >
            −
          </button>
          <span className="w-16 text-center font-mono text-foreground">{(detail * 2 + 1) * CELL} m</span>
          <button
            type="button"
            onClick={() => setDetail(Math.min(detail + 1, 4))}
            className="size-6 rounded-sm bg-secondary text-foreground"
          >
            +
          </button>
        </div>
        <label className="mt-3 block text-muted-foreground">
          <span className="flex">
            Speed<span className="ml-auto font-mono text-foreground">{speed.toFixed(0)} m/s</span>
          </span>
          <input
            type="range"
            min={2}
            max={300}
            value={speed}
            onChange={(event) => setSpeed(Number(event.target.value))}
            className="w-full accent-primary"
          />
        </label>
        <p className="mt-2 text-muted-foreground">
          Click an entity · drag to look · WASD or ZQSD to fly · Space and C up and down · Shift faster · wheel sets the
          speed
        </p>
      </aside>
      {picked && (
        <aside
          aria-label="Entity"
          className="absolute right-3 bottom-3 w-72 rounded-md border border-border bg-card p-3 text-xs"
        >
          <header className="mb-2 flex items-center gap-2">
            <h2 className="min-w-0 flex-1 truncate font-mono text-foreground select-text">{picked.name}</h2>
            <button
              type="button"
              aria-label="Close"
              onClick={() => setPicked(null)}
              className="grid size-5 place-items-center rounded-sm hover:bg-muted"
            >
              <X className="size-3.5" />
            </button>
          </header>
          <Properties
            rows={[
              ['Model', picked.name, true],
              ['Position', [picked.x, picked.y, picked.z].map((value) => value.toFixed(1)).join(', '), true],
              ['Detail', { high: 'Up close', low: 'Stand-in', far: 'Distant stand-in' }[picked.detail]],
              ['Distance', `${picked.distance.toFixed(0)} m`, true],
            ]}
          />
          <button
            type="button"
            onClick={() => onFind(picked.name)}
            className="mt-2 inline-flex h-6 items-center gap-1 rounded-sm px-1.5 text-foreground hover:bg-muted"
          >
            <Search className="size-3.5" />
            Find its model
          </button>
        </aside>
      )}
      {status && (
        <div className="absolute bottom-3 left-3 rounded-md border border-border bg-card px-3 py-2 font-mono text-xs text-muted-foreground">
          <p className="flex items-center gap-2 text-foreground">
            <Compass className="size-3.5 text-primary" />
            {compass[Math.round(status.heading / 45) % 8]} {status.heading.toFixed(0)}° · {status.fps} fps
          </p>
          <p>
            {status.x.toFixed(1)} {status.y.toFixed(1)} {status.z.toFixed(1)}
          </p>
          <p>
            {status.loaded} cells{status.fetching ? ` · loading ${status.fetching}…` : ''}
          </p>
          {status.error && <p className="max-w-80 truncate text-destructive">{status.error}</p>}
        </div>
      )}
    </main>
  );
}
