"use client";

import React, { useState, useEffect } from "react";
import { Sparkles, RefreshCw, X, BookOpen, PlusCircle } from "lucide-react";

export interface FactItem {
  id: number;
  title: string;
  description: string;
  category: string;
  scope: string;
  factNumber: number;
  totalFacts: number;
  source_attribution?: string;
  contributed_by?: string;
}

export function cleanFactTitle(title: string): string {
  return String(title || "").trim().replace(/^\[(.+)\]$/, "$1").trim();
}

const CATEGORY_LABELS: Record<string, string> = {
  world_record: "World Record",
  product_birthplace: "Product Origin",
  historical_first: "Historical First",
  roadside_oddity: "Roadside Oddity",
  strange_but_true: "Strange But True",
  notable_origin: "Notable Origin",
  oddity: "Local Oddity",
  discovery: "Curious Discovery",
  forgotten_history: "Forgotten History",
  local_history: "Local Lore & History",
  history: "Local History",
  quirk: "Local Quirk",
};

interface FunFactsModalProps {
  isOpen: boolean;
  onClose: () => void;
  cityName: string;
  facts: FactItem[];
}

export function FunFactsModal({ isOpen, onClose, cityName, facts }: FunFactsModalProps) {
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen || !facts || facts.length === 0) return null;

  return (
    <div
      className="fixed inset-0 z-[9999] flex items-center justify-center p-3 md:p-6 bg-black/70 backdrop-blur-sm animate-in fade-in duration-200"
      onClick={onClose}
    >
      <div
        className="relative w-full max-w-2xl bg-white rounded-2xl shadow-2xl border border-slate-200 max-h-[88vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between bg-slate-50">
          <div>
            <div className="text-[10px] font-black uppercase tracking-widest text-amber-700 flex items-center gap-1.5">
              <Sparkles size={12} className="text-amber-600" />
              <span>Local Oddities, History &amp; Landmarks</span>
            </div>
            <h2 className="text-base md:text-lg font-black uppercase tracking-tight text-slate-900 mt-0.5">
              {cityName} Fun Facts &amp; Curiosities ({facts.length})
            </h2>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-slate-200 hover:bg-slate-300 text-slate-700 flex items-center justify-center font-bold text-sm transition-all cursor-pointer"
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        {/* Modal Body */}
        <div id="fun-facts-modal-list" className="p-5 overflow-y-auto space-y-4 flex-1 divide-y divide-slate-100">
          {facts.map((fact, idx) => {
            const displayCategory = CATEGORY_LABELS[fact.category] || fact.category?.replace(/_/g, " ") || "Curiosity";

            return (
              <div key={fact.id || idx} className={`${idx > 0 ? "pt-4" : ""} group`}>
                <div className="flex items-center justify-between gap-2 mb-1.5 flex-wrap">
                  <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">
                    Item #{idx + 1}
                  </span>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {fact.source_attribution && (
                      <span className="text-[9px] font-semibold text-slate-500 bg-slate-50 border border-slate-200/70 px-2 py-0.5 rounded-full">
                        {fact.source_attribution}
                      </span>
                    )}
                    <span className="text-[9px] font-extrabold uppercase px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200/60">
                      {displayCategory}
                    </span>
                  </div>
                </div>
                <h4 className="text-[13px] font-black text-slate-900 mb-1">
                  {cleanFactTitle(fact.title)}
                </h4>
                <p className="text-[12px] text-slate-600 leading-relaxed">
                  {fact.description}
                </p>
              </div>
            );
          })}

          {/* Curiosity Disclaimer */}
          <div className="pt-4 mt-2">
            <p className="text-[10px] text-slate-400 leading-relaxed italic bg-slate-50 p-2.5 rounded-xl border border-slate-100">
              Compiled from public archives, historical records, and community contributors for educational and curiosity exploration. Content includes local folklore, anecdotes, and roadside trivia. LiveTimeData makes no representations or warranties regarding completeness or accuracy.
            </p>
          </div>
        </div>

        {/* Modal Footer */}
        <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5 sm:gap-3">
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <button
              type="button"
              onClick={() => {
                onClose();
                window.dispatchEvent(new CustomEvent("openModal", { detail: "share_insights" }));
              }}
              className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 sm:py-1.5 rounded-full bg-slate-950 hover:bg-blue-600 text-white text-[10px] font-black uppercase tracking-wider transition-all shadow-xs cursor-pointer whitespace-nowrap"
            >
              <PlusCircle size={12} />
              <span>Submit a Fact for {cityName}</span>
            </button>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 sm:py-1.5 rounded-full bg-slate-200 hover:bg-slate-300 text-slate-800 text-[10px] font-black uppercase tracking-wider transition-all cursor-pointer text-center"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

interface FeaturedFactCardProps {
  cityName: string;
  stateName?: string;
  countryName?: string;
  lat?: number;
  lon?: number;
  initialFact?: FactItem | null;
  initialAllFacts?: FactItem[];
  onExploreAll?: () => void;
}

export default function FeaturedFactCard({
  cityName,
  stateName,
  countryName,
  lat,
  lon,
  initialFact,
  initialAllFacts,
  onExploreAll,
}: FeaturedFactCardProps) {
  const ssrProvided = initialAllFacts !== undefined;
  const [featuredFact, setFeaturedFact] = useState<FactItem | null>(initialFact || (initialAllFacts && initialAllFacts[0]) || null);
  const [allFacts, setAllFacts] = useState<FactItem[]>(initialAllFacts || (initialFact ? [initialFact] : []));
  const [loading, setLoading] = useState(!ssrProvided && !initialFact);
  const [modalOpen, setModalOpen] = useState(false);
  const [currentIdx, setCurrentIdx] = useState(initialFact && typeof initialFact.factNumber === "number" ? initialFact.factNumber - 1 : 0);

  useEffect(() => {
    if (ssrProvided) {
      setAllFacts(initialAllFacts || []);
      setFeaturedFact(initialFact || (initialAllFacts && initialAllFacts[0]) || null);
      setLoading(false);
      return;
    }

    let isMounted = true;
    async function loadFacts() {
      if (!cityName) return;
      if (initialFact && initialFact.title) {
        setLoading(false);
        return;
      }
      setLoading(true);
      try {
        const latParam = typeof lat === "number" && !isNaN(lat) ? `&lat=${lat}` : "";
        const lonParam = typeof lon === "number" && !isNaN(lon) ? `&lng=${lon}` : "";
        const query = `/api/facts/featured?city=${encodeURIComponent(cityName)}&state=${encodeURIComponent(stateName || "")}&country=${encodeURIComponent(countryName || "")}${latParam}${lonParam}`;
        const res = await fetch(query);
        const data = await res.json();
        if (data.ok && isMounted) {
          setFeaturedFact(data.featured || null);
          setAllFacts(data.allFacts || []);
          if (data.featured && typeof data.featured.factNumber === "number") {
            setCurrentIdx(data.featured.factNumber - 1);
          }
        }
      } catch (err) {
        console.warn("Featured fact load warning:", err);
      } finally {
        if (isMounted) setLoading(false);
      }
    }
    loadFacts();
    return () => {
      isMounted = false;
    };
  }, [cityName, stateName, countryName, lat, lon, ssrProvided, initialFact, initialAllFacts]);

  const handleNextFact = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (allFacts.length === 0) return;
    const nextIdx = (currentIdx + 1) % allFacts.length;
    setCurrentIdx(nextIdx);
    setFeaturedFact({
      ...allFacts[nextIdx],
      factNumber: nextIdx + 1,
      totalFacts: allFacts.length,
    });
  };

  if (loading && !featuredFact) {
    return null;
  }

  if (!featuredFact || allFacts.length === 0) return null;

  const scopeLabel = `${cityName.toUpperCase()} FUN FACT`;

  return (
    <>
      {/* Featured Fact Card - Positioned at top of Right Rail */}
      <div className="w-full bg-white border border-gray-200/90 rounded-2xl p-4 shadow-sm hover:shadow-md transition-all mb-5 relative overflow-hidden group">
        {/* Subtle accent top border */}
        <div className="absolute top-0 left-0 right-0 h-1 bg-gradient-to-r from-amber-400 via-orange-500 to-pink-500" />

        {/* Header Row */}
        <div className="flex items-center justify-between gap-2 mb-2.5 pt-1">
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full bg-amber-50 border border-amber-200/80 text-[10px] font-black tracking-wider text-amber-900 uppercase">
            <Sparkles size={11} className="text-amber-600" />
            <span>{scopeLabel} • #{featuredFact.factNumber} OF {allFacts.length || featuredFact.totalFacts}</span>
          </div>

          {allFacts.length > 1 && (
            <button
              type="button"
              onClick={handleNextFact}
              title="Rotate to next fact"
              className="inline-flex items-center gap-1 text-[10px] font-bold text-slate-500 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 px-2 py-1 rounded-full transition-all cursor-pointer"
            >
              <RefreshCw size={10} className="group-hover:rotate-45 transition-transform" />
              <span>Next</span>
            </button>
          )}
        </div>

        {/* Fact Title */}
        <h3 className="text-[13px] font-black text-slate-900 leading-snug tracking-tight mb-1.5">
          {cleanFactTitle(featuredFact.title)}
        </h3>

        {/* Fact Description */}
        <p className="text-[11px] text-slate-600 leading-relaxed line-clamp-3 mb-3">
          {featuredFact.description}
        </p>

        {/* Action Buttons: Stacked on Mobile, Side-by-Side on Desktop */}
        <div className="pt-3 border-t border-slate-100 flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
          <button
            type="button"
            onClick={() => (onExploreAll ? onExploreAll() : setModalOpen(true))}
            className="inline-flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 rounded-full bg-blue-600 hover:bg-blue-700 text-white text-[10px] font-black uppercase tracking-wider transition-all shadow-xs cursor-pointer whitespace-nowrap"
          >
            <BookOpen size={12} />
            <span>Explore More Facts</span>
          </button>

          <button
            type="button"
            onClick={() => window.dispatchEvent(new CustomEvent("openModal", { detail: "share_insights" }))}
            className="inline-flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 rounded-full bg-slate-950 hover:bg-blue-600 text-white text-[10px] font-black uppercase tracking-wider transition-all shadow-xs cursor-pointer whitespace-nowrap"
          >
            <PlusCircle size={12} />
            <span>Submit a Fact for {cityName}</span>
          </button>
        </div>
      </div>

      {!onExploreAll && (
        <FunFactsModal
          isOpen={modalOpen}
          onClose={() => setModalOpen(false)}
          cityName={cityName}
          facts={allFacts}
        />
      )}
    </>
  );
}
