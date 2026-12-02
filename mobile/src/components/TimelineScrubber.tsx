import * as Haptics from 'expo-haptics';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { type LayoutChangeEvent, StyleSheet, Text, View } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import Animated, {
  runOnJS,
  type SharedValue,
  useAnimatedStyle,
  useSharedValue,
} from 'react-native-reanimated';
import { useTheme } from '../context/AppContext';
import type { ScrubberAnchor } from '../utils/timeline';

interface TimelineScrubberProps {
  anchors: ScrubberAnchor[];
  totalRows: number;
  scrollFraction: SharedValue<number>;
  onScrubToRow: (rowIndex: number) => void;
  onScrubStateChange?: (scrubbing: boolean) => void;
}

const THUMB_HEIGHT = 44;

export const TimelineScrubber = React.memo<TimelineScrubberProps>(function TimelineScrubber({
  anchors,
  totalRows,
  scrollFraction,
  onScrubToRow,
  onScrubStateChange,
}) {
  const { colors } = useTheme();
  const [isDragging, setIsDragging] = useState(false);
  const [activeLabel, setActiveLabel] = useState('');

  const trackHeight = useSharedValue(1);
  const draggingSV = useSharedValue(false);
  const dragFraction = useSharedValue(0);

  const lastBucketRef = useRef('');
  const lastRowRef = useRef(-1);

  const resolveForFraction = useCallback(
    (fraction: number) => {
      if (anchors.length === 0 || totalRows === 0) return;
      const clamped = Math.max(0, Math.min(1, fraction));
      const targetRow = Math.min(totalRows - 1, Math.round(clamped * (totalRows - 1)));

      // Binary search for nearest anchor at or before targetRow
      let lo = 0;
      let hi = anchors.length - 1;
      let chosen = anchors[0];
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (anchors[mid].rowIndex <= targetRow) {
          chosen = anchors[mid];
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }

      if (chosen.label !== lastBucketRef.current) {
        lastBucketRef.current = chosen.label;
        Haptics.selectionAsync().catch(() => {});
        setActiveLabel(chosen.label);
      }
      if (targetRow !== lastRowRef.current) {
        lastRowRef.current = targetRow;
        onScrubToRow(targetRow);
      }
    },
    [anchors, totalRows, onScrubToRow],
  );

  const handleScrubStart = useCallback(
    (frac: number) => {
      lastRowRef.current = -1;
      setIsDragging(true);
      onScrubStateChange?.(true);
      resolveForFraction(frac);
    },
    [onScrubStateChange, resolveForFraction],
  );

  const handleScrubEnd = useCallback(() => {
    setIsDragging(false);
    onScrubStateChange?.(false);
  }, [onScrubStateChange]);

  const panGesture = useMemo(
    () =>
      Gesture.Pan()
        .minDistance(0)
        .minPointers(1)
        .maxPointers(1)
        .onBegin((e) => {
          draggingSV.set(true);
          const h = Math.max(1, trackHeight.get());
          const frac = Math.max(0, Math.min(1, e.y / h));
          dragFraction.set(frac);
          runOnJS(handleScrubStart)(frac);
        })
        .onUpdate((e) => {
          const h = Math.max(1, trackHeight.get());
          const frac = Math.max(0, Math.min(1, e.y / h));
          dragFraction.set(frac);
          runOnJS(resolveForFraction)(frac);
        })
        .onFinalize(() => {
          draggingSV.set(false);
          runOnJS(handleScrubEnd)();
        }),
    [draggingSV, trackHeight, dragFraction, handleScrubStart, resolveForFraction, handleScrubEnd],
  );

  const handleLayout = useCallback(
    (e: LayoutChangeEvent) => {
      trackHeight.set(Math.max(1, e.nativeEvent.layout.height - THUMB_HEIGHT));
    },
    [trackHeight],
  );

  const thumbAnimatedStyle = useAnimatedStyle(() => {
    const raw = draggingSV.get() ? dragFraction.get() : scrollFraction.get();
    const clamped = Math.max(0, Math.min(1, raw));
    return {
      transform: [{ translateY: clamped * trackHeight.get() }],
    };
  });

  const bubbleAnimatedStyle = useAnimatedStyle(() => {
    const clamped = Math.max(0, Math.min(1, dragFraction.get()));
    const y = Math.max(4, clamped * trackHeight.get() - 4);
    return {
      transform: [{ translateY: y }],
    };
  });

  if (anchors.length < 2 || totalRows < 24) {
    return null;
  }

  return (
    <GestureDetector gesture={panGesture}>
      <View style={styles.container} onLayout={handleLayout}>
        <Animated.View
          style={[
            styles.thumb,
            {
              backgroundColor: isDragging ? colors.primary : colors.surfaceHigh,
              borderColor: colors.outlineVariant,
            },
            thumbAnimatedStyle,
          ]}
        >
          <View
            style={[
              styles.thumbGrip,
              { backgroundColor: isDragging ? colors.onPrimary : colors.onSurfaceVariant },
            ]}
          />
          <View
            style={[
              styles.thumbGrip,
              { backgroundColor: isDragging ? colors.onPrimary : colors.onSurfaceVariant },
            ]}
          />
        </Animated.View>

        {isDragging && activeLabel ? (
          <Animated.View
            pointerEvents="none"
            style={[
              styles.bubble,
              {
                backgroundColor: colors.surface,
                borderColor: colors.outlineVariant,
              },
              bubbleAnimatedStyle,
            ]}
          >
            <Text style={[styles.bubbleText, { color: colors.onSurface }]}>{activeLabel}</Text>
          </Animated.View>
        ) : null}
      </View>
    </GestureDetector>
  );
});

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
    top: 0,
    right: 2,
    width: 24,
    height: THUMB_HEIGHT,
    borderRadius: 22,
    borderCurve: 'continuous',
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    boxShadow: '0 2px 6px rgba(0, 0, 0, 0.16)',
  },
  thumbGrip: {
    width: 10,
    height: 2,
    borderRadius: 1,
  },
  bubble: {
    position: 'absolute',
    top: 0,
    right: 40,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
    borderCurve: 'continuous',
    borderWidth: 1,
    boxShadow: '0 3px 8px rgba(0, 0, 0, 0.18)',
  },
  bubbleText: {
    fontSize: 13,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
});
