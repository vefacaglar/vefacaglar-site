"use client";
import { useId, useRef, useState } from "react";
import type { TvPreferences as Preferences } from "../../../../lib/tvPreferences";
import { mergeTvPreferences } from "../../../../lib/mergeTvPreferences";
import { setTvPersonalNote, setTvPersonalRating, setTvSaved } from "../preferences.actions";
import styles from "./TvPreferences.module.css";

export default function TvPreferences({ seriesId, initial }: { seriesId: number; initial: Preferences }) {
  const ratingId = useId();
  const noteId = useId();
  const [preferences, setPreferences] = useState(initial);
  const preferencesRef = useRef(initial);
  const savedRating = { value: preferences.rating, version: preferences.ratingVersion };
  const savedNote = { value: preferences.note, version: preferences.noteVersion };
  const [saved, setSaved] = useState(initial.saved);
  const [rating, setRating] = useState<number | null>(initial.rating);
  const [note, setNote] = useState(initial.note ?? "");
  const [ratingPending, setRatingPending] = useState(false);
  const [notePending, setNotePending] = useState(false);
  const [savedPending, setSavedPending] = useState(false);
  const [ratingMessage, setRatingMessage] = useState<string | null>(null);
  const [noteMessage, setNoteMessage] = useState<string | null>(null);
  const [ratingError, setRatingError] = useState<string | null>(null);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [savedError, setSavedError] = useState<string | null>(null);
  const [savedMessage, setSavedMessage] = useState<string | null>(null);
  const [noteConflict, setNoteConflict] = useState(false);
  const ratingBusy = useRef(false);
  const noteBusy = useRef(false);
  const savedBusy = useRef(false);

  function mergeSaved(incoming: Preferences) {
    const merged = mergeTvPreferences(preferencesRef.current, incoming);
    preferencesRef.current = merged;
    setPreferences(merged);
    return merged;
  }

  async function saveSeries() {
    if (savedBusy.current) return;
    savedBusy.current = true;
    setSavedPending(true);
    setSavedError(null);
    setSavedMessage(null);
    try {
      const result = await setTvSaved(seriesId, saved, preferences.savedVersion);
      const merged = result.preferences ? mergeSaved(result.preferences) : null;
      if (result.error) setSavedError(result.error);
      else if (merged) {
        setSaved(merged.saved);
        setSavedMessage(merged.saved ? "TV series saved." : "TV series removed from saved.");
      }
    } catch { setSavedError("Your saved status could not be confirmed. Try saving again."); }
    finally { savedBusy.current = false; setSavedPending(false); }
  }

  async function saveRating(value: number | null) {
    if (ratingBusy.current) return;
    ratingBusy.current = true;
    setRatingPending(true);
    setRatingError(null);
    setRatingMessage(null);
    try {
      const result = await setTvPersonalRating(seriesId, value, savedRating.version);
      const merged = result.preferences ? mergeSaved(result.preferences) : null;
      if (result.error) setRatingError(result.error);
      else if (merged) {
        setRating(merged.rating);
        setRatingMessage(value === null ? "Rating cleared." : "Rating saved.");
      }
    } catch { setRatingError("Your rating could not be confirmed. Try saving again."); }
    finally { ratingBusy.current = false; setRatingPending(false); }
  }
  async function saveNote(value: string | null) {
    if (noteBusy.current) return;
    noteBusy.current = true;
    setNotePending(true);
    setNoteError(null);
    setNoteMessage(null);
    try {
      const result = await setTvPersonalNote(seriesId, value, savedNote.version);
      const merged = result.preferences ? mergeSaved(result.preferences) : null;
      setNoteConflict(!!result.conflict);
      if (result.error) setNoteError(result.error);
      else if (merged) {
        setNote(merged.note ?? "");
        setNoteMessage(merged.note === null ? "Note cleared." : "Note saved.");
      }
    } catch { setNoteError("Your note could not be confirmed. Your draft is preserved. Try saving again."); }
    finally { noteBusy.current = false; setNotePending(false); }
  }

  return <section className={styles.preferences} aria-labelledby={`${ratingId}-title`}>
    <h2 id={`${ratingId}-title`}>Your TV series</h2>
    <form className={styles.savedForm} onSubmit={(event) => { event.preventDefault(); void saveSeries(); }}>
      <div className={styles.heading}>
        <label className={styles.saveChoice}>
          <input type="checkbox" checked={saved} disabled={savedPending} onChange={(event) => { setSaved(event.target.checked); setSavedMessage(null); }} />
          Save to your library
        </label>
        <span className={styles.saved}>{preferences.saved ? "Saved" : "Not saved"}</span>
      </div>
      <button type="submit" className="btnGhost" disabled={savedPending || saved === preferences.saved}>{savedPending ? "Saving…" : "Save changes"}</button>
      {savedError && <p className={styles.error} role="alert">{savedError}</p>}
      <p className={styles.status} role="status">{savedMessage || (savedPending ? "Saving…" : "")}</p>
    </form>
    <form className={styles.ratingForm} onSubmit={(event) => { event.preventDefault(); void saveRating(rating); }}>
      <div className={styles.heading}>
        <span id={`${ratingId}-label`}>Your rating</span>
        <span className={styles.saved}>{savedRating.value === null ? "Not rated" : `Saved ${savedRating.value} / 10`}</span>
      </div>
      <fieldset className={styles.ratingChoices} disabled={ratingPending}>
        <legend className={styles.srOnly}>Your rating out of 10</legend>
        {Array.from({ length: 10 }, (_, index) => index + 1).map((value) => <label className={styles.ratingOption} key={value}>
          <input className={styles.ratingInput} type="radio" name={ratingId} value={value} checked={rating === value}
            onChange={() => { setRating(value); setRatingMessage(null); }} aria-label={`${value} out of 10`} />
          <span className={styles.ratingBox}>{value}</span>
        </label>)}
      </fieldset>
      <div className={styles.actions}>
        <button type="submit" className="btnAccent" disabled={ratingPending || rating === savedRating.value}>{ratingPending ? "Saving…" : "Save rating"}</button>
        {savedRating.value !== null && <button type="button" className="btnGhost" disabled={ratingPending} onClick={() => { setRating(null); void saveRating(null); }}>Clear rating</button>}
      </div>
      {ratingError && <p className={styles.error} role="alert">{ratingError}</p>}
      <p className={styles.status} role="status">{ratingMessage || (ratingPending ? "Saving rating…" : "")}</p>
    </form>
    <form className={styles.noteForm} onSubmit={(event) => { event.preventDefault(); void saveNote(note); }}>
      <div className={styles.heading}><label htmlFor={noteId}>Personal note</label><span className={styles.saved}>Only you can see this</span></div>
      <textarea id={noteId} value={note} onChange={(event) => { setNote(event.target.value); setNoteMessage(null); }}
        maxLength={2000} rows={5} disabled={notePending} className={styles.note} aria-describedby={`${noteId}-hint`} />
      <p id={`${noteId}-hint`} className={styles.counter}>{note.length.toLocaleString("en-GB")} / 2,000</p>
      {noteConflict && <div className={styles.conflict}><span>Currently saved note</span><p>{savedNote.value || "No saved note."}</p></div>}
      <div className={styles.actions}>
        <button type="submit" className="btnAccent" disabled={notePending || (note.trim() || null) === savedNote.value}>{notePending ? "Saving…" : "Save note"}</button>
        {savedNote.value !== null && <button type="button" className="btnGhost" disabled={notePending} onClick={() => void saveNote(null)}>Clear note</button>}
      </div>
      {noteError && <p className={styles.error} role="alert">{noteError}</p>}
      <p className={styles.status} role="status">{noteMessage || (notePending ? "Saving note…" : "")}</p>
    </form>
  </section>;
}
