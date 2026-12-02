import React from 'react';
import { StyleSheet, View } from 'react-native';

interface Props {
  size?: number;
}

export const LuminaLogo: React.FC<Props> = ({ size = 28 }) => {
  const petal = size * 0.42;
  const r = petal;
  return (
    <View style={[styles.root, { width: size, height: size, borderRadius: size * 0.24 }]}>
      <View
        style={[
          styles.petal,
          {
            width: petal,
            height: petal,
            top: size * 0.08,
            left: size * 0.5,
            borderTopLeftRadius: r,
            borderTopRightRadius: r,
            backgroundColor: '#EA4335',
          },
        ]}
      />
      <View
        style={[
          styles.petal,
          {
            width: petal,
            height: petal,
            top: size * 0.5,
            right: size * 0.08,
            borderTopRightRadius: r,
            borderBottomRightRadius: r,
            backgroundColor: '#FBBC04',
          },
        ]}
      />
      <View
        style={[
          styles.petal,
          {
            width: petal,
            height: petal,
            bottom: size * 0.08,
            right: size * 0.5,
            borderBottomLeftRadius: r,
            borderBottomRightRadius: r,
            backgroundColor: '#34A853',
          },
        ]}
      />
      <View
        style={[
          styles.petal,
          {
            width: petal,
            height: petal,
            bottom: size * 0.5,
            left: size * 0.08,
            borderTopLeftRadius: r,
            borderBottomLeftRadius: r,
            backgroundColor: '#4285F4',
          },
        ]}
      />
    </View>
  );
};

const styles = StyleSheet.create({
  root: {
    position: 'relative',
    overflow: 'hidden',
  },
  petal: {
    position: 'absolute',
  },
});
