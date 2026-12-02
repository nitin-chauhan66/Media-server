import * as Haptics from 'expo-haptics';
import React, { useCallback, useRef, useState } from 'react';
import { PanResponder, StyleSheet, Text, View } from 'react-native';
import { useApp } from '../context/AppContext';
import type { ScrubberAnchor } from '../utils/timeline';

interface TimelineScrubberProps {
  anchors: ScrubberAnchor[];
  totalRows: number;
  scrollFraction: number;
  onScrubToRow: (rowIndex: number) => void;
  onScrubStateChange?: (scrubbing: boolean) => void;
}

export const TimelineScrubber: React.FC<TimelineScrubberProps> = ({
  anchors,
  totalRows,
  scrollFraction,
  onScrubToRow,
  onScrubStateChange,
}) => {
  const { colors } = useApp();
  const [dragging, setDragging] = useState(false);
  const [activeFraction, setActiveFraction] = useState(0);
  const [activeLabel, setActiveLabel] = useState('');
  const trackHeightRef = useRef(1);
  const lastBucketRef = useRef('');

  const resolveForFraction = useCallback(
    (fraction: number) => {
      if (anchors.length === 0 || totalRows === 0) return;
      const clamped = Math.max(0, Math.min(1, fraction));
      setActiveFraction(clamped);

      const targetRow = Math.min(totalRows - 1, Math.round(clamped * (totalRows - 1)));
      // Find nearest anchor at or before targetRow
      let chosen = anchors[0];
      for (let i = 0; i < anchors.length; i++) {
        if (anchors[i].rowIndex <= targetRow) {
          chosen = anchors[i];
        } else {
          break;
        }
      }

      if (chosen.label !== lastBucketRef.current) {
        lastBucketRef.current = chosen.label;
        Haptics.selectionAsync().catch(() => {});
      }
      setActiveLabel(chosen.label);
      onScrubToRow(targetRow);
    },
    [anchors, totalRows, onScrubToRow],
  );

  const panResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => anchors.length > 1,
      onMoveShouldSetPanResponder: () => anchors.length > 1,
      onPanResponderGrant: (evt) => {
        setDragging(true);
        onScrubStateChange?.(true);
        const y = evt.nativeEvent.locationY;
        resolveForFraction(y / Math.max(1, trackHeightRef.current));
      },
      onPanResponderMove: (evt) => {
        const y = evt.nativeEvent.locationY;
        resolveForFraction(y / Math.max(1, trackHeightRef.current));
      },
      onPanResponderRelease: () => {
        setDragging(false);
        onScrubStateChange?.(false);
      },
      onPanResponderTerminate: () => {
        setDragging(false);
        onScrubStateChange?.(false);
      },
    }),
  ).current;

  if (anchors.length < 2 || totalRows < 24) {
    return null;
  }

  const displayFraction = dragging ? activeFraction : Math.max(0, Math.min(1, scrollFraction));

  return (
    <View
      style={styles.container}
      onLayout={(e) => {
        trackHeightRef.current = Math.max(1, e.nativeEvent.layout.height - 44);
      }}
      {...panResponder.panHandlers}
    >
      <View
        style={[
          styles.thumb,
          {
            top: displayFraction * Math.max(0, trackHeightRef.current),
            backgroundColor: dragging ? colors.primary : colors.surfaceHigh,
            borderColor: colors.outlineVariant,
          },
        ]}
      >
        <View
          style={[
            styles.thumbGrip,
            { backgroundColor: dragging ? colors.onPrimary : colors.onSurfaceVariant },
          ]}
        />
        <View
          style={[
            styles.thumbGrip,
            { backgroundColor: dragging ? colors.onPrimary : colors.onSurfaceVariant },
          ]}
        />
      </View>

      {dragging && activeLabel ? (
        <View
          pointerEvents="none"
          style={[
            styles.bubble,
            {
              top: Math.max(4, displayFraction * Math.max(0, trackHeightRef.current) - 4),
              backgroundColor: colors.surface,
              borderColor: colors.outlineVariant,
            },
          ]}
        >
          <Text style={[styles.bubbleText, { color: colors.onSurface }]}>{activeLabel}</Text>
        </View>
      ) : null}
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    position: 'absolute',
    right: 2,
    top: 12,
    bottom: 12,
    width: 34,
    zIndex: 20,
  },
  thumb: {
    position: 'absolute',
    right: 2,
    width: 24,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    shadowColor: '#000',
    shadowOpacity: 0.16,
    shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  thumbGrip: {
    width: 10,
    height: 2,
    borderRadius: 1,
  },
  bubble: {
    position: 'absolute',
    right: 40,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    borderWidth: 1,
    shadowColor: '#000',
    shadowOpacity: 0.18,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 6,
  },
  bubbleText: {
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
});
