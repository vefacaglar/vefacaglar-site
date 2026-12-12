"use client";
import { useId, useRef, useState } from "react";
import { useLocale } from "../../../../components/LocaleProvider";
import { getDictionary } from "../../../../dictionaries";
import type { TvPreferences as Preferences } from "../../../../lib/tvPreferences";
import { mergeTvPreferences } from "../../../../lib/mergeTvPreferences";
import { setTvPersonalNote, setTvPersonalRating, setTvSaved } from "../preferences.actions";
import styles from "./TvPreferences.module.css";

export default function TvPreferences({ seriesId, initial }: { seriesId: number; initial: Preferences }) {
  const locale = useLocale();
  const dict = getDictionary(locale);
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
        setSavedMessage(merged.saved ? dict.tv_pref_saved_yes : dict.tv_pref_saved_no);
      }
    } catch { setSavedError(dict.tv_pref_saved_unconfirmed); }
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
        setRatingMessage(value === null ? dict.tv_pref_rating_cleared : dict.tv_pref_rating_saved);
      }
    } catch { setRatingError(dict.tv_pref_rating_unconfirmed); }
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
        setNoteMessage(merged.note === null ? dict.tv_pref_note_cleared : dict.tv_pref_note_saved);
      }
    } catch { setNoteError(dict.tv_pref_note_unconfirmed); }
    finally { noteBusy.current = false; setNotePending(false); }
  }

  return <section className={styles.preferences} aria-labelledby={`${ratingId}-title`}>
    <h2 id={`${ratingId}-title`}>{dict.tv_your_series}</h2>
    <form className={styles.savedForm} onSubmit={(event) => { event.preventDefault(); void saveSeries(); }}>
      <div className={styles.heading}>
        <label className={styles.saveChoice}>
          <input type="checkbox" checked={saved} disabled={savedPending} onChange={(event) => { setSaved(event.target.checked); setSavedMessage(null); }} />
          {dict.tv_pref_save_library}
        </label>
        <span className={styles.saved}>{preferences.saved ? dict.tv_pref_saved : dict.tv_pref_not_saved}</span>
      </div>
      <button type="submit" className="btnGhost" disabled={savedPending || saved === preferences.saved}>{savedPending ? dict.tv_pref_saving : dict.tv_pref_save_changes}</button>
      {savedError && <p className={styles.error} role="alert">{savedError}</p>}
      <p className={styles.status} role="status">{savedMessage || (savedPending ? dict.tv_pref_saving : "")}</p>
    </form>
    <form className={styles.ratingForm} onSubmit={(event) => { event.preventDefault(); void saveRating(rating); }}>
      <div className={styles.heading}>
        <span id={`${ratingId}-label`}>{dict.tv_pref_your_rating}</span>
        <span className={styles.saved}>{savedRating.value === null ? dict.tv_pref_not_rated : dict.tv_pref_saved_rating.replace("{value}", String(savedRating.value))}</span>
      </div>
      <fieldset className={styles.ratingChoices} disabled={ratingPending}>
        <legend className={styles.srOnly}>{dict.tv_pref_rating_legend}</legend>
        {Array.from({ length: 10 }, (_, index) => index + 1).map((value) => <label className={styles.ratingOption} key={value}>
          <input className={styles.ratingInput} type="radio" name={ratingId} value={value} checked={rating === value}
            onChange={() => { setRating(value); setRatingMessage(null); }} aria-label={dict.tv_pref_rating_option.replace("{value}", String(value))} />
          <span className={styles.ratingBox}>{value}</span>
        </label>)}
      </fieldset>
      <div className={styles.actions}>
        <button type="submit" className="btnAccent" disabled={ratingPending || rating === savedRating.value}>{ratingPending ? dict.tv_pref_saving : dict.tv_pref_save_rating}</button>
        {savedRating.value !== null && <button type="button" className="btnGhost" disabled={ratingPending} onClick={() => { setRating(null); void saveRating(null); }}>{dict.tv_pref_clear_rating}</button>}
      </div>
      {ratingError && <p className={styles.error} role="alert">{ratingError}</p>}
      <p className={styles.status} role="status">{ratingMessage || (ratingPending ? dict.tv_pref_saving_rating : "")}</p>
    </form>
    <form className={styles.noteForm} onSubmit={(event) => { event.preventDefault(); void saveNote(note); }}>
      <div className={styles.heading}><label htmlFor={noteId}>{dict.tv_pref_note}</label><span className={styles.saved}>{dict.tv_pref_private}</span></div>
      <textarea id={noteId} value={note} onChange={(event) => { setNote(event.target.value); setNoteMessage(null); }}
        maxLength={2000} rows={5} disabled={notePending} className={styles.note} aria-describedby={`${noteId}-hint`} />
      <p id={`${noteId}-hint`} className={styles.counter}>{note.length.toLocaleString(locale === "tr" ? "tr-TR" : "en-GB")} / {(2000).toLocaleString(locale === "tr" ? "tr-TR" : "en-GB")}</p>
      {noteConflict && <div className={styles.conflict}><span>{dict.tv_pref_current_note}</span><p>{savedNote.value || dict.tv_pref_no_note}</p></div>}
      <div className={styles.actions}>
        <button type="submit" className="btnAccent" disabled={notePending || (note.trim() || null) === savedNote.value}>{notePending ? dict.tv_pref_saving : dict.tv_pref_save_note}</button>
        {savedNote.value !== null && <button type="button" className="btnGhost" disabled={notePending} onClick={() => void saveNote(null)}>{dict.tv_pref_clear_note}</button>}
      </div>
      {noteError && <p className={styles.error} role="alert">{noteError}</p>}
      <p className={styles.status} role="status">{noteMessage || (notePending ? dict.tv_pref_saving_note : "")}</p>
    </form>
  </section>;
}
